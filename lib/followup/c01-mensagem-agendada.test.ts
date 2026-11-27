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

import {CHANNEL_PROVIDER_META} from "@/lib/channels/capabilities";
import { conteudoDoModelo } from "@/lib/channels/meta/conteudo-modelo";
import { renderTemplatePreview } from "@/lib/channels/meta/render-template";
import type { EscolhaAgendada } from "./c01-agendada-escolha";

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
  destino?: string;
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
  const modelos: Array<Record<string, unknown>> = [];
  const sequencias: Array<Record<string, unknown>> = [];
  let anterior: typeof crons | undefined;
  const query = async (sql: string, p: any[] = []) => {
    if (sql === "begin") { anterior = structuredClone(crons); return {rows:[]}; }
    if (sql === "commit") { anterior = undefined; return {rows:[]}; }
    if (sql === "rollback") { if (anterior) { crons.clear(); for (const [k,v] of anterior) crons.set(k,v); } anterior=undefined; return {rows:[]}; }
    const marca = /c01:agendada:([a-z-]+)/.exec(sql)?.[1];
    if (marca) sqls.set(marca, sql);
    switch (marca) {
      case "modelos": return {rows:modelos};
      case "sequencias": return {rows:sequencias};
      case "conversa": {
        const c = conversas.get(p[1]);
        if (!c) return { rows: [] };
        return {
          rows: [{ destino:"teste", ...c, is_blocked: false, is_anonymized: false, is_merged_into: null, is_personal: false, nao_contatar: naoContatar.has(c.contact_id), boundary: { conversation_id: c.id, service_revision: 1 } }],
        };
      }
      case "vivos":
        return {
          rows: [...crons.values()]
            .filter((c) => c.contact_id === p[1] && c.enabled && !c.cancelled_at && !("followup_enrollment_id" in c.payload))
            .sort((a, b) => +a.next_run_at - +b.next_run_at)
            .map((c) => ({ id: c.id, next_run_at: c.next_run_at, source: c.payload.source ?? null, conversa: c.payload.c01_agendada?.conversation_id ?? null, escolha:c.payload.c01_agendada?.escolha })),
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
            destino:cv?.destino ?? "teste",status: cv?.status ?? null, assigned_to_user_id: cv?.assigned_to_user_id ?? null,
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
    modelos,sequencias,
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
  db.conversas.set(CONV_A, { id: CONV_A, contact_id: CONTATO_A, status: "open", assigned_to_user_id: null, last_inbound_at: at("2026-11-24T19:50:00Z"), provider: CHANNEL_PROVIDER_META });
  db.conversas.set(CONV_B, { id: CONV_B, contact_id: CONTATO_B, status: "open", assigned_to_user_id: null, last_inbound_at: at("2026-11-24T19:50:00Z"), provider: CHANNEL_PROVIDER_META });
});

const AGORA = at("2026-11-24T20:00:00Z"); // 17h00 de Brasília
function agendar(extra: Partial<Parameters<typeof agendarMensagemC01>[1]> = {}) {
  return agendarMensagemC01(db.pool, {
    organizationId: ORG,
    conversationId: CONV_A,
    autor: { id: AUTORA, nome: "Vendedora" },
    texto: "Oi, passando para confirmar a sua inscrição.",
    destinoConfirmado:"teste",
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

describe("Modelo e sequência na mesma hora marcada", () => {
  const segunda = at("2026-11-26T15:00:00Z");
  const nome = "mensagem_de_teste";
  const meta = {name:nome,language:"pt_BR",parameterFormat:"POSITIONAL"};
  function usarModelo(): Extract<EscolhaAgendada,{tipo:"modelo"}> {
    const components = [{type:"BODY" as const,text:"Olá, {{1}}!"}];
    const valores = {"1":"Pessoa"};
    const m = {nome,idioma:"pt_BR",contrato:"v1",channel_session_id:CONTATO_B, components,parameter_format:"POSITIONAL"};
    db.modelos.push(m);
    return {tipo:"modelo",nome,idioma:m.idioma,contrato:m.contrato,channel_session_id:m.channel_session_id,valores,
      conteudo: conteudoDoModelo(renderTemplatePreview(components,valores,meta))};
  }
  function usarSequencia(): Extract<EscolhaAgendada,{tipo:"sequencia"}> {
    db.sequencias.push({id:CONTATO_A,active_version_id:CONTATO_B,name:nome,papel:"manager",tipo:null});
    return {tipo:"sequencia",pointer_id:CONTATO_A,version_id:CONTATO_B,nome};
  }
  it("recusa o telefone que mudou entre a prévia e a confirmação", async()=>{
    const escolha=usarModelo(); db.conversas.get(CONV_A)!.destino="mudou";
    expect(await agendar({escolha})).toMatchObject({ok:false,codigo:"destino_mudou"});
    expect(db.crons.size).toBe(0);
  });
  it("só modelo aprovado com as variáveis da prévia agenda e executa fora da janela", async()=>{
    const escolha=usarModelo();
    expect(await agendar({escolha:{...escolha, valores:{}},para:segunda})).toMatchObject({codigo:"escolha_indisponivel"});
    expect(await agendar({escolha:{...escolha,conteudo:"outra prévia"},para:segunda})).toMatchObject({codigo:"escolha_indisponivel"});
    const r=await agendar({escolha,para:segunda}); expect(r.ok).toBe(true); if (!r.ok) throw Error(r.codigo);
    expect(await agendar({escolha,para:segunda})).toMatchObject({ok:true,ja_estava:true,id:r.id});
    expect((await agendar({escolha:{...escolha,conteudo:"outro"},para:segunda})).ok).toBe(false);
    expect(await disparar(r.id,segunda)).toBe("enviado");
    expect(enviadas[0]).toMatchObject({escolha,texto:"Olá, Pessoa!",conversationId:CONV_A});
    expect(await disparar(r.id,segunda)).toBe("nada"); expect(enviadas).toHaveLength(1);
  });
  it("modelo sem recibo não repete, libera o estado quando o canal confirma",async()=>{
    const r=await agendar({escolha:usarModelo()}); if(!r.ok) throw Error(r.codigo);
    const enviar=vi.fn(async()=>({status:"sending",sent_at:null}));
    expect(await disparar(r.id,AGORA,{enviar})).toBe("nao_enviado");
    expect(await disparar(r.id,AGORA,{enviar})).toBe("nada");
    expect(enviar).toHaveBeenCalledTimes(1);
    const estado=async()=>(await listarMensagensC01(db.pool,{organizationId:ORG,conversationId:CONV_A,agora:segunda}))?.itens[0]?.situacao;
    expect(await estado()).toBe("sem_confirmacao");
    db.mensagens.set(r.id,{status:"delivered",sent_at:AGORA});expect(await estado()).toBe("enviada");
  });
  it("recusa no disparo o modelo alterado e o contato que mudou de número",async()=>{
    const escolha=usarModelo(); const r=await agendar({escolha}); if (!r.ok) throw Error(r.codigo);
    db.modelos[0]!.components=[{type:"BODY",text:"Conteúdo alterado."}];
    expect(await disparar(r.id,AGORA)).toBe("nao_enviado");
    expect(db.crons.get(r.id)?.last_error).toBe("nao_enviado:escolha_indisponivel");
    db.modelos.length=0;
    const outro=await agendar({escolha:usarModelo(),chave:CONTATO_B}); if (!outro.ok) throw Error(outro.codigo);
    db.conversas.get(CONV_A)!.destino="outro";
    expect(await disparar(outro.id,AGORA)).toBe("nao_enviado");
    expect(db.crons.get(outro.id)?.last_error).toBe("nao_enviado:destino_mudou");
    expect(enviadas).toHaveLength(0);
  });
  it("fora da janela aceita uma sequência formada apenas por modelos aprovados",async()=>{
    const escolha=usarSequencia();
    expect(await agendar({escolha,para:segunda})).toMatchObject({codigo:"depois_da_janela"});
    db.sequencias[0]!.graph={nodes:[{type:"trigger"},{type:"action",config:{mode:"template"}},{type:"end"}]};
    const r=await agendar({escolha,para:segunda});if(!r.ok)throw Error(r.codigo);
    const iniciarSequencia=vi.fn(async()=>{});
    expect(await disparar(r.id,segunda,{iniciarSequencia})).toBe("sequencia_iniciada");
    expect(iniciarSequencia).toHaveBeenCalledTimes(1);
  });
  it("marca a inscrição uma vez, sem registrá-la como mensagem entregue",async()=>{
    const escolha=usarSequencia();
    const r=await agendar({escolha}); if (!r.ok) throw Error(r.codigo);
    const iniciarSequencia=vi.fn(async()=>{});
    expect(await disparar(r.id,AGORA,{iniciarSequencia})).toBe("sequencia_iniciada");
    expect(await disparar(r.id,AGORA,{iniciarSequencia})).toBe("nada");
    expect(iniciarSequencia).toHaveBeenCalledTimes(1);expect(enviadas).toHaveLength(0);
    const lista=await listarMensagensC01(db.pool,{organizationId:ORG,conversationId:CONV_A,agora:AGORA});
    expect(lista?.itens[0]).toMatchObject({escolha,situacao:"sequencia_iniciada",enviada_em:null});
  });
  it("cancela a sequência por resposta e recusa mudança de versão",async()=>{
    const escolha=usarSequencia(); const r=await agendar({escolha}); if (!r.ok) throw Error(r.codigo);
    db.conversas.get(CONV_A)!.last_inbound_at=AGORA;
    const iniciarSequencia=vi.fn(async()=>{});
    expect(await disparar(r.id,AGORA,{iniciarSequencia})).toBe("cancelado");
    const outro=await agendar({escolha,chave:CONTATO_B}); if (!outro.ok) throw Error(outro.codigo);
    db.sequencias[0]!.active_version_id=CONV_B;
    expect(await disparar(outro.id,AGORA,{iniciarSequencia})).toBe("nao_enviado");
    expect(iniciarSequencia).toHaveBeenCalledTimes(0);
  });
  it("uma chave encerrada não cancela o compromisso que se tentava trocar",async()=>{
    const r=await agendar(); if (!r.ok) throw Error(r.codigo);
    const outro=await agendar({substituirId:r.id,chave:CONTATO_B}); if (!outro.ok) throw Error(outro.codigo);
    expect(await agendar({substituirId:outro.id})).toMatchObject({codigo:"chave_ja_usada"});
    expect(db.crons.get(outro.id)?.enabled).toBe(true);
  });
});
