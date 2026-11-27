/* eslint-disable @typescript-eslint/no-explicit-any -- dublê do banco, sem rede (como em lib/mcp/tools/retorno-da-equipe.test.ts) */
/**
 * (C01, c01.38) Mensagem com hora marcada: a regra inteira contra um banco falso que responde às
 * consultas marcadas (`/* c01:agendada:* *\/`). O SQL em si não roda aqui (risco anotado no C01.md);
 * o que se prova é a decisão: duplicidade, isolamento, Brasília, janela de 24 h, quem assumiu,
 * cancelamento quando o cliente escreve e o desfecho gravado na linha.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/agent-engine/db/trava-de-efeito", () => ({
  comTravaDeEfeito: async (pool: { query: unknown }, chave: string, fn: (t: unknown) => Promise<unknown>) => {
    chaves.push(chave);
    if (travaOcupada) return { ocupado: true };
    return { ocupado: false, resultado: await fn({ db: pool, conferir: async () => {}, signal: new AbortController().signal }) };
  },
}));

import {
  agendarMensagemC01,
  cancelarAgendadasPorRespostaC01,
  cancelarMensagemC01,
  conferirHorario,
  executarAgendadaC01,
  idDoAgendamento,
  instanteDeBrasilia,
  listarMensagensC01,
  partesDeBrasilia,
  type EnviarAgendada,
} from "./c01-mensagem-agendada";

const ORG = "00000000-0000-4000-8000-000000000001";
const AUTORA = "00000000-0000-4000-8000-0000000000a1";
const OUTRA = "00000000-0000-4000-8000-0000000000b2";
const CONV_A = "00000000-0000-4000-8000-00000000c0a1";
const CONV_B = "00000000-0000-4000-8000-00000000c0b2";
const CONTATO_A = "00000000-0000-4000-8000-00000000d0a1";
const CONTATO_B = "00000000-0000-4000-8000-00000000d0b2";

let chaves: string[] = [];
let travaOcupada = false;

interface Cron {
  id: string;
  contact_id: string;
  payload: Record<string, any>;
  next_run_at: Date;
  enabled: boolean;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  last_error: string | null;
}
interface Conversa {
  id: string;
  contact_id: string;
  status: string;
  assigned_to_user_id: string | null;
  last_inbound_at: Date | null;
  provider: string | null;
}

/** Banco falso: cada consulta do módulo traz uma marca, e a marca diz o que responder. */
function bancoFalso() {
  const crons = new Map<string, Cron>();
  const conversas = new Map<string, Conversa>();
  const membros = new Map<string, string>([[AUTORA, "agent"], [OUTRA, "agent"]]);
  const mensagens = new Map<string, { status: string; sent_at: Date | null }>();
  let modo: string | null = null;
  /** (c01.39) Contatos com a etiqueta "não chamar" (no contato ou num negócio, o SQL decide). */
  const naoContatar = new Set<string>();
  const sqls = new Map<string, string>();
  const nossa = (c: Cron) => c.payload.source === "c01_agendada";
  const query = async (sql: string, p: any[] = []) => {
    const marca = /c01:agendada:([a-z-]+)/.exec(sql)?.[1];
    if (marca) sqls.set(marca, sql);
    switch (marca) {
      case "conversa": {
        const c = conversas.get(p[1]);
        if (!c) return { rows: [] };
        return {
          rows: [{ ...c, is_blocked: false, is_anonymized: false, is_merged_into: null, is_personal: false, nao_contatar: naoContatar.has(c.contact_id), boundary: { conversation_id: c.id, service_revision: 1 } }],
        };
      }
      case "vivos":
        return {
          rows: [...crons.values()]
            .filter((c) => c.contact_id === p[1] && c.enabled && !c.cancelled_at && !("followup_enrollment_id" in c.payload))
            .sort((a, b) => +a.next_run_at - +b.next_run_at)
            .map((c) => ({ id: c.id, next_run_at: c.next_run_at, source: c.payload.source ?? null, conversa: c.payload.c01_agendada?.conversation_id ?? null })),
        };
      case "inserir": {
        if (crons.has(p[0])) return { rows: [] };
        crons.set(p[0], { id: p[0], contact_id: p[2], payload: p[3], next_run_at: p[4], enabled: true, cancelled_at: null, cancel_reason: null, last_error: null });
        return { rows: [{ id: p[0], next_run_at: p[4] }] };
      }
      case "cancelar": {
        const c = crons.get(p[2]);
        if (!c || c.contact_id !== p[1] || !nossa(c) || c.cancelled_at || !(c.enabled || c.last_error === null)) return { rowCount: 0, rows: [] };
        Object.assign(c, { enabled: false, cancelled_at: new Date(), cancel_reason: p[3] });
        return { rowCount: 1, rows: [] };
      }
      case "uma": {
        const c = crons.get(p[2]);
        return { rows: c && c.contact_id === p[1] && nossa(c) && c.payload.c01_agendada.conversation_id === p[3] ? [{ id: c.id }] : [] };
      }
      case "destino": {
        const c = conversas.get(p[1]);
        return { rows: c ? [{ contact_id: c.contact_id, last_inbound_at: c.last_inbound_at, name: "Cliente teste", phone_number: "+550000" }] : [] };
      }
      case "lista":
        return {
          rows: [...crons.values()]
            .filter((c) => c.contact_id === p[1] && nossa(c) && c.payload.c01_agendada.conversation_id === p[3])
            .map((c) => ({ ...c, agendada: c.payload.c01_agendada, msg_status: mensagens.get(c.id)?.status ?? null, msg_sent_at: mensagens.get(c.id)?.sent_at ?? null })),
        };
      case "no-envio": {
        const c = crons.get(p[2]);
        if (!c || c.contact_id !== p[1] || !nossa(c)) return { rows: [] };
        const a = c.payload.c01_agendada;
        const cv = conversas.get(a.conversation_id);
        const papel = membros.get(a.criado_por_user_id) ?? null;
        return {
          rows: [{
            cancelled_at: c.cancelled_at, last_error: c.last_error, agendada: a,
            conversa_id: cv && cv.contact_id === c.contact_id ? cv.id : null,
            status: cv?.status ?? null, assigned_to_user_id: cv?.assigned_to_user_id ?? null,
            last_inbound_at: cv?.last_inbound_at ?? null, provider: cv?.provider ?? null,
            is_blocked: false, is_anonymized: false, is_merged_into: null, is_personal: false,
            nao_contatar: naoContatar.has(c.contact_id),
            autor_papel: papel, autor_ativo: papel !== null, modo,
            msg_status: mensagens.get(c.id)?.status ?? null,
          }],
        };
      }
      case "resultado": {
        const c = crons.get(p[2]);
        if (c && c.contact_id === p[1] && !c.cancelled_at) Object.assign(c, { enabled: false, last_error: p[3] });
        return { rowCount: c ? 1 : 0, rows: [] };
      }
      case "cliente-respondeu": {
        let n = 0;
        for (const c of crons.values()) {
          const a = c.payload.c01_agendada;
          const cv = a && conversas.get(a.conversation_id);
          if (c.contact_id !== p[1] || !nossa(c) || c.cancelled_at || !(c.enabled || c.last_error === null) || mensagens.has(c.id)) continue;
          if (!cv?.last_inbound_at || (a.ultima_do_lead !== null && +cv.last_inbound_at <= Date.parse(a.ultima_do_lead))) continue;
          Object.assign(c, { enabled: false, cancelled_at: new Date(), cancel_reason: "lead_respondeu" });
          n++;
        }
        return { rowCount: n, rows: [] };
      }
      default:
        throw new Error(`consulta sem marca: ${sql.slice(0, 60)}`);
    }
  };
  return {
    pool: { query } as any,
    crons,
    conversas,
    membros,
    mensagens,
    naoContatar,
    sqls,
    setModo: (m: string | null) => (modo = m),
  };
}

const at = (iso: string) => new Date(iso);
let db: ReturnType<typeof bancoFalso>;
let enviadas: Parameters<EnviarAgendada>[0][];
const enviar: EnviarAgendada = async (input) => {
  enviadas.push(input);
  return { status: "sent", sent_at: "2026-11-24T20:10:01.000Z" };
};

beforeEach(() => {
  chaves = [];
  travaOcupada = false;
  enviadas = [];
  db = bancoFalso();
  // 24/11, cliente escreveu 16h50 de Brasília (19h50 UTC), canal oficial com janela de 24 h.
  db.conversas.set(CONV_A, { id: CONV_A, contact_id: CONTATO_A, status: "open", assigned_to_user_id: null, last_inbound_at: at("2026-11-24T19:50:00Z"), provider: "meta_cloud" });
  db.conversas.set(CONV_B, { id: CONV_B, contact_id: CONTATO_B, status: "open", assigned_to_user_id: null, last_inbound_at: at("2026-11-24T19:50:00Z"), provider: "meta_cloud" });
});

const AGORA = at("2026-11-24T20:00:00Z"); // 17h00 de Brasília
function agendar(extra: Partial<Parameters<typeof agendarMensagemC01>[1]> = {}) {
  return agendarMensagemC01(db.pool, {
    organizationId: ORG,
    conversationId: CONV_A,
    autor: { id: AUTORA, nome: "Vendedora" },
    texto: "Oi, passando para confirmar a sua inscrição.",
    para: instanteDeBrasilia("2026-11-24", "17:10"),
    chave: "11111111-1111-4111-8111-111111111111",
    agora: AGORA,
    ...extra,
  });
}
const disparar = (id: string, agora: Date, opts: Partial<Parameters<typeof executarAgendadaC01>[2]> = {}) =>
  executarAgendadaC01(db.pool, { organization_id: ORG, contact_id: db.crons.get(id)!.contact_id, payload: db.crons.get(id)!.payload }, { agora: () => agora, enviar, ...opts });

describe("horário de Brasília", () => {
  it("17h10 de Brasília é 20h10 UTC; a volta dá a mesma data e hora", () => {
    expect(instanteDeBrasilia("2026-11-24", "17:10")?.toISOString()).toBe("2026-11-24T20:10:00.000Z");
    expect(instanteDeBrasilia("2026-11-24", "23:30")?.toISOString()).toBe("2026-11-25T02:30:00.000Z");
    expect(partesDeBrasilia("2026-11-25T02:30:00.000Z")).toEqual({ data: "2026-11-24", hora: "23:30" });
  });
  it("data ou hora que não existem não viram outro dia", () => {
    expect(instanteDeBrasilia("2026-02-30", "10:00")).toBeNull();
    expect(instanteDeBrasilia("2026-11-24", "25:00")).toBeNull();
    expect(instanteDeBrasilia("24/11/2026", "10:00")).toBeNull();
  });
  it("recusa passado, longe demais e depois do fim da janela", () => {
    const fim = at("2026-11-25T19:50:00Z");
    expect(conferirHorario(at("2026-11-24T19:59:00Z"), AGORA, fim)).toBe("cedo_demais");
    expect(conferirHorario(at("2027-01-30T20:00:00Z"), AGORA, undefined)).toBe("longe_demais");
    expect(conferirHorario(at("2026-11-25T19:50:00Z"), AGORA, fim)).toBe("depois_da_janela");
    expect(conferirHorario(at("2026-11-25T19:49:00Z"), AGORA, fim)).toBeNull();
    expect(conferirHorario(at("2026-11-26T10:00:00Z"), AGORA, undefined)).toBeNull(); // canal sem janela
  });
});

describe("agendar", () => {
  it("grava o texto literal, no instante exato, sob a trava do contato", async () => {
    const r = await agendar();
    expect(r).toMatchObject({ ok: true, para: "2026-11-24T20:10:00.000Z", ja_estava: false });
    const [cron] = [...db.crons.values()];
    expect(cron!.payload).toMatchObject({ source: "c01_agendada", conversation_id: CONV_A, c01_agendada: { texto: "Oi, passando para confirmar a sua inscrição.", criado_por_user_id: AUTORA, ultima_do_lead: "2026-11-24T19:50:00.000Z" } });
    expect(chaves).toEqual([`callback:${ORG}:${CONTATO_A}`]);
  });

  it("clicar duas vezes grava uma linha só", async () => {
    const a = await agendar();
    const b = await agendar();
    expect(a.ok && b.ok && a.id === b.id).toBe(true);
    expect(b).toMatchObject({ ja_estava: true });
    expect(db.crons.size).toBe(1);
    expect(idDoAgendamento(ORG, CONV_A, AUTORA, "k")).toBe(idDoAgendamento(ORG, CONV_A, AUTORA, "k"));
    expect(idDoAgendamento(ORG, CONV_A, AUTORA, "k")).not.toBe(idDoAgendamento(ORG, CONV_B, AUTORA, "k"));
  });

  it("um agendamento vivo por conversa: outro pede reprogramar; reprogramar troca a linha", async () => {
    const a = await agendar();
    const outro = await agendar({ chave: "22222222-2222-4222-8222-222222222222" });
    expect(outro).toMatchObject({ ok: false, codigo: "ja_existe" });
    if (!a.ok) throw new Error("devia ter agendado");
    const b = await agendar({ chave: "33333333-3333-4333-8333-333333333333", substituirId: a.id, para: instanteDeBrasilia("2026-11-24", "18:00") });
    expect(b).toMatchObject({ ok: true, para: "2026-11-24T21:00:00.000Z" });
    expect(db.crons.get(a.id)).toMatchObject({ enabled: false, cancel_reason: "reprogramada" });
    expect([...db.crons.values()].filter((c) => c.enabled)).toHaveLength(1);
  });

  it("não passa por cima de um retorno que não é desta tela", async () => {
    db.crons.set("retorno", { id: "retorno", contact_id: CONTATO_A, payload: { source: "equipe" }, next_run_at: at("2026-11-24T22:00:00Z"), enabled: true, cancelled_at: null, cancel_reason: null, last_error: null });
    expect(await agendar()).toMatchObject({ ok: false, codigo: "outro_retorno", quando: "2026-11-24T22:00:00.000Z" });
  });

  it("recusa horário depois do fim da janela de 24 h e conversa encerrada", async () => {
    expect(await agendar({ para: instanteDeBrasilia("2026-11-25", "17:00") })).toMatchObject({ ok: false, codigo: "depois_da_janela" });
    db.conversas.get(CONV_A)!.status = "closed";
    expect(await agendar()).toMatchObject({ ok: false, codigo: "conversa_indisponivel" });
    expect(db.crons.size).toBe(0);
  });

  it("trava ocupada não grava nada", async () => {
    travaOcupada = true;
    expect(await agendar()).toEqual({ ok: false, codigo: "ocupado" });
    expect(db.crons.size).toBe(0);
  });
});

describe("isolamento entre conversas", () => {
  it("o que foi marcado numa conversa não aparece nem se cancela pela outra", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    expect(await agendar({ conversationId: CONV_B, chave: "44444444-4444-4444-8444-444444444444" })).toMatchObject({ ok: true });
    expect(await cancelarMensagemC01(db.pool, { organizationId: ORG, conversationId: CONV_B, id: a.id })).toBe("nao_encontrada");
    const listaB = await listarMensagensC01(db.pool, { organizationId: ORG, conversationId: CONV_B, agora: AGORA });
    expect(listaB!.itens.map((i) => i.id)).not.toContain(a.id);
    expect(db.crons.get(a.id)!.enabled).toBe(true);
  });
});

describe("no horário", () => {
  it("prova da equipe: marcada para 17h10, o cliente escreve 17h05, às 17h10 nada sai", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    db.conversas.get(CONV_A)!.last_inbound_at = at("2026-11-24T20:05:00Z"); // 17h05
    const lista = await listarMensagensC01(db.pool, { organizationId: ORG, conversationId: CONV_A, agora: at("2026-11-24T20:06:00Z") });
    expect(lista!.itens[0]).toMatchObject({ situacao: "cliente_respondeu" });
    expect(await disparar(a.id, at("2026-11-24T20:10:00Z"))).toBe("cancelado");
    expect(enviadas).toHaveLength(0);
    expect(db.crons.get(a.id)).toMatchObject({ enabled: false, cancel_reason: "lead_respondeu" });
  });

  it("sem resposta do cliente, sai o texto dela, com ela como autora, e o desfecho fica gravado", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    expect(await disparar(a.id, at("2026-11-24T20:10:00Z"))).toBe("enviado");
    expect(enviadas).toEqual([{ organizationId: ORG, conversationId: CONV_A, autorId: AUTORA, id: a.id, texto: "Oi, passando para confirmar a sua inscrição." }]);
    expect(db.crons.get(a.id)!.last_error).toBe("enviado:2026-11-24T20:10:01.000Z");
    // A fila repete o disparo: nada sai de novo.
    expect(await disparar(a.id, at("2026-11-24T20:11:00Z"))).toBe("nada");
    expect(enviadas).toHaveLength(1);
  });

  it("assumida pela própria autora envia; assumida por outra pessoa não", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    Object.assign(db.conversas.get(CONV_A)!, { status: "claimed", assigned_to_user_id: AUTORA });
    expect(await disparar(a.id, at("2026-11-24T20:10:00Z"))).toBe("enviado");

    const b = await agendar({ conversationId: CONV_B, chave: "55555555-5555-4555-8555-555555555555" });
    if (!b.ok) throw new Error("devia ter agendado");
    Object.assign(db.conversas.get(CONV_B)!, { status: "claimed", assigned_to_user_id: OUTRA });
    db.membros.set(AUTORA, "manager"); // nem gestora passa por cima de quem assumiu
    expect(await disparar(b.id, at("2026-11-24T20:10:00Z"))).toBe("nao_enviado");
    expect(db.crons.get(b.id)!.last_error).toBe("nao_enviado:outra_pessoa_assumiu");
    expect(enviadas.map((e) => e.conversationId)).toEqual([CONV_A]);
  });

  it("janela de 24 h fechada: não manda texto livre e guarda o motivo", async () => {
    const a = await agendar({ para: instanteDeBrasilia("2026-11-25", "16:45") });
    if (!a.ok) throw new Error("devia ter agendado");
    expect(await disparar(a.id, at("2026-11-25T19:51:00Z"))).toBe("nao_enviado");
    expect(enviadas).toHaveLength(0);
    expect(db.crons.get(a.id)).toMatchObject({ last_error: "nao_enviado:janela_fechada", cancelled_at: null });
    const lista = await listarMensagensC01(db.pool, { organizationId: ORG, conversationId: CONV_A, agora: at("2026-11-25T19:52:00Z") });
    expect(lista!.itens[0]).toMatchObject({ situacao: "nao_enviada", motivo: "janela_fechada" });
  });

  it("quem agendou perdeu o acesso: não envia", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    db.setModo("own"); // vendedora só vê as dela, e a conversa está sem dona
    expect(await disparar(a.id, at("2026-11-24T20:10:00Z"))).toBe("nao_enviado");
    expect(db.crons.get(a.id)!.last_error).toBe("nao_enviado:sem_acesso");
    db.setModo(null);
    db.membros.delete(AUTORA);
    const b = await agendar({ conversationId: CONV_B, chave: "66666666-6666-4666-8666-666666666666" });
    if (!b.ok) throw new Error("devia ter agendado");
    expect(await disparar(b.id, at("2026-11-24T20:10:00Z"))).toBe("nao_enviado");
    expect(db.crons.get(b.id)!.last_error).toBe("nao_enviado:sem_acesso");
    expect(enviadas).toHaveLength(0);
  });

  it("cancelada pela equipe não sai", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    expect(await cancelarMensagemC01(db.pool, { organizationId: ORG, conversationId: CONV_A, id: a.id })).toBe("cancelada");
    expect(await cancelarMensagemC01(db.pool, { organizationId: ORG, conversationId: CONV_A, id: a.id })).toBe("ja_encerrada");
    expect(await disparar(a.id, at("2026-11-24T20:10:00Z"))).toBe("nada");
    expect(enviadas).toHaveLength(0);
  });

  it("recusa do envio vira desfecho; erro passageiro sobe para a fila tentar de novo", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    const falha = new Error("rede");
    await expect(disparar(a.id, at("2026-11-24T20:10:00Z"), { enviar: async () => { throw falha; } })).rejects.toBe(falha);
    expect(db.crons.get(a.id)!.last_error).toBeNull();
    const recusa = new Error("contato bloqueado");
    expect(await disparar(a.id, at("2026-11-24T20:10:30Z"), { enviar: async () => { throw recusa; }, recusa: (e) => (e === recusa ? "contact_blocked" : null) })).toBe("nao_enviado");
    expect(db.crons.get(a.id)!.last_error).toBe("nao_enviado:contact_blocked");
  });

  it("canal recusou (status failed) e atendimento que mudou ficam registrados", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    expect(await disparar(a.id, at("2026-11-24T20:10:00Z"), { enviar: async () => ({ status: "failed", sent_at: null }) })).toBe("nao_enviado");
    expect(db.crons.get(a.id)!.last_error).toBe("nao_enviado:envio_recusado");

    const b = await agendar({ conversationId: CONV_B, chave: "77777777-7777-4777-8777-777777777777" });
    if (!b.ok) throw new Error("devia ter agendado");
    const mudou = new Error("fronteira");
    await expect(disparar(b.id, at("2026-11-24T20:10:00Z"), { enviar: async () => { throw mudou; }, atendimentoMudou: (e) => e === mudou })).rejects.toBe(mudou);
    expect(db.crons.get(b.id)!.last_error).toBe("nao_enviado:atendimento_mudou");
  });

  it("trava ocupada no disparo sobe como erro (a fila repete a conferência inteira)", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    travaOcupada = true;
    await expect(disparar(a.id, at("2026-11-24T20:10:00Z"))).rejects.toThrow("c01_agendada_trava_ocupada");
    expect(enviadas).toHaveLength(0);
  });
});

describe("(c01.39) etiqueta não chamar", () => {
  it("recusa ao agendar e nada é gravado", async () => {
    db.naoContatar.add(CONTATO_A);
    expect(await agendar()).toEqual({ ok: false, codigo: "nao_contatar" });
    expect(db.crons.size).toBe(0);
    expect(db.sqls.get("conversa")).toMatch(/'nao-contatar' = any\(c\.tags\) or exists \(select 1 from crm_leads nc_l/);
  });

  it("a etiqueta entrou depois de agendar: no horário não sai e o motivo fica gravado", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    db.naoContatar.add(CONTATO_A);
    expect(await disparar(a.id, at("2026-11-24T20:10:00Z"))).toBe("nao_enviado");
    expect(enviadas).toHaveLength(0);
    expect(db.crons.get(a.id)!.last_error).toBe("nao_enviado:nao_contatar");
    expect(db.sqls.get("no-envio")).toMatch(/'nao-contatar' = any\(c\.tags\)/);
    const lista = await listarMensagensC01(db.pool, { organizationId: ORG, conversationId: CONV_A, agora: at("2026-11-24T20:11:00Z") });
    expect(lista!.itens[0]).toMatchObject({ situacao: "nao_enviada", motivo: "nao_contatar" });
  });

  it("tirar a etiqueta libera o próximo agendamento", async () => {
    db.naoContatar.add(CONTATO_A);
    expect(await agendar()).toMatchObject({ ok: false, codigo: "nao_contatar" });
    db.naoContatar.delete(CONTATO_A);
    expect(await agendar()).toMatchObject({ ok: true });
  });
});

describe("revisão c01.38", () => {
  it("N4: o worker caiu com a mensagem já gravada; na repetição nada sai de novo e fica sem confirmação", async () => {
    const a = await agendar();
    if (!a.ok) throw new Error("devia ter agendado");
    const caiu = new Error("worker caiu no meio do envio");
    const enviarECair: EnviarAgendada = async (input) => {
      db.mensagens.set(input.id, { status: "sending", sent_at: null });
      throw caiu;
    };
    await expect(disparar(a.id, at("2026-11-24T20:10:00Z"), { enviar: enviarECair })).rejects.toBe(caiu);
    expect(await disparar(a.id, at("2026-11-24T20:11:00Z"))).toBe("nao_enviado");
    expect(enviadas).toHaveLength(0);
    expect(db.crons.get(a.id)!.last_error).toBe("nao_enviado:entrega_indeterminada");
    const lista = await listarMensagensC01(db.pool, { organizationId: ORG, conversationId: CONV_A, agora: at("2026-11-24T20:12:00Z") });
    expect(lista!.itens[0]).toMatchObject({ situacao: "sem_confirmacao", motivo: "entrega_indeterminada" });
    // Se o canal confirmar depois, a tela mostra enviada.
    db.mensagens.set(a.id, { status: "sent", sent_at: at("2026-11-24T20:10:05Z") });
    const depois = await listarMensagensC01(db.pool, { organizationId: ORG, conversationId: CONV_A, agora: at("2026-11-24T20:13:00Z") });
    expect(depois!.itens[0]).toMatchObject({ situacao: "enviada" });
  });

  it("N6b: o cliente escreveu e a agendada sai da frente já, sem esperar o horário", async () => {
    const a = await agendar();
    const b = await agendar({ conversationId: CONV_B, chave: "88888888-8888-4888-8888-888888888888" });
    if (!a.ok || !b.ok) throw new Error("devia ter agendado");
    // Mesma última mensagem que estava na tela ao agendar: nada muda.
    expect(await cancelarAgendadasPorRespostaC01(db.pool, ORG, CONTATO_A)).toBe(0);
    db.conversas.get(CONV_A)!.last_inbound_at = at("2026-11-24T20:05:00Z");
    expect(await cancelarAgendadasPorRespostaC01(db.pool, ORG, CONTATO_A)).toBe(1);
    expect(db.crons.get(a.id)).toMatchObject({ enabled: false, cancel_reason: "lead_respondeu" });
    expect(db.crons.get(b.id)!.enabled).toBe(true); // outro contato
    expect(chaves.at(-1)).toBe(`callback:${ORG}:${CONTATO_A}`);
    // A vaga do contato fica livre para outro agendamento.
    expect(await agendar({ chave: "99999999-9999-4999-8999-999999999999" })).toMatchObject({ ok: true });
  });
});
