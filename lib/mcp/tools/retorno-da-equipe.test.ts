/* eslint-disable @typescript-eslint/no-explicit-any -- dublê do banco e do agendador, sem rede */
/**
 * (C01, -c01.34) As ferramentas da equipe: agendar e cancelar o retorno pelo Claude da pessoa.
 * O banco é um dublê com as linhas que as consultas leem (cron_jobs do pedido, job_queue, recibo
 * do envio); o agendador é dublado e GRAVA a linha, para a releitura achar o que foi gravado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const pessoa = vi.fn();
const agenda = vi.fn();
const cancela = vi.fn();
const lista = vi.fn();
const preparar = vi.fn();
const travaOcupada = { valor: false };
vi.mock("@/lib/comercial-operacoes/consultas", () => ({ pessoaDaChave: (...a: any[]) => pessoa(...a) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({ query: (...a: any[]) => sql(...(a as [string, any[]])) }) }));
vi.mock("@/lib/agent-engine/db/trava-de-efeito", () => ({
  comTravaDeEfeito: async (_p: unknown, chave: string, fn: (t: any) => Promise<unknown>) => {
    chavesDaTrava.push(chave);
    if (travaOcupada.valor) return { ocupado: true };
    return { ocupado: false, resultado: await fn({ db: { query: (...a: any[]) => sql(...(a as [string, any[]])) }, conferir: async () => {}, signal: new AbortController().signal }) };
  },
}));
vi.mock("@/lib/followup/retorno-crm", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  agendaRetornoNoCrm: (...a: any[]) => agenda(...a),
  cancelaRetornoNoCrm: (...a: any[]) => cancela(...a),
  listaRetornosNoCrm: (...a: any[]) => lista(...a),
}));
vi.mock("./enviar-modelo-meta", () => ({ preparar: (...a: any[]) => preparar(...a) }));
const roteia = vi.fn();
vi.mock("@/lib/agent-engine/agent/resolve-turn-agent", () => ({ resolveConversationTurn: (...a: any[]) => roteia(...a) }));
// A faixa das 8h às 21h depende da hora em que a suíte roda: dublada como "aberta"; o teste da faixa usa a real.
const janela = vi.fn();
vi.mock("@/lib/agent-engine/agent/janela-de-atendimento", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  msAteAJanelaAbrir: (...a: any[]) => janela(...a),
}));
vi.mock("./_users", () => ({
  resolveUserNames: async (_s: unknown, ids: string[]) =>
    new Map(ids.map((id) => [id, ({ "aaaaaaaa-0000-4000-8000-000000000001": "Priscila Lopes", "aaaaaaaa-0000-4000-8000-000000000002": "Maria Luísa L. de Cerqueira", "aaaaaaaa-0000-4000-8000-000000000003": "Maria Souza", "aaaaaaaa-0000-4000-8000-000000000005": "Ana Paula" } as any)[id] ?? null])),
}));

import { CONVERSA_DIFERENTE } from "@/lib/followup/retorno-crm";
import { crmAgendarRetornoDaEquipe as agendar, crmCancelarRetornoDaEquipe as cancelar } from "./retorno-da-equipe";
import type { McpContext } from "../types";

const ORG = "22222222-2222-4222-8222-222222222222",
  CONV = "33333333-3333-4333-8333-333333333333",
  CONV_B = "33333333-3333-4333-8333-3333333333bb",
  TOKEN = "44444444-4444-4444-8444-444444444444";
const U = { u1: "aaaaaaaa-0000-4000-8000-000000000001", u2: "aaaaaaaa-0000-4000-8000-000000000002", u3: "aaaaaaaa-0000-4000-8000-000000000003", u4: "aaaaaaaa-0000-4000-8000-000000000004", u5: "aaaaaaaa-0000-4000-8000-000000000005" } as const;
const SESSAO = "55555555-5555-4555-8555-555555555555";
const MARINA = "66666666-6666-4666-8666-666666666666";
const AGORA = new Date();
const QUANDO = new Date(Math.ceil((+AGORA + 3 * 3_600_000) / 60_000) * 60_000).toISOString();

/** Linhas de `cron_jobs` do retorno da equipe, como o agendador as grava. */
type Linha = { id: string; contact_id: string; enabled: boolean; cancelled_at: string | null; cancel_reason: string | null; last_error: string | null; next_run_at: string; payload: any };
let cron: Linha[] = [];
let jobs: Array<{ id: string; status: string; attempts?: number; pedido_id: string }> = [];
let recibos: Record<string, string> = {};
let chavesDaTrava: string[] = [];
const sql = vi.fn(async (q: string, p: any[] = []) => {
  if (q.includes("c01:retorno-equipe:linhas")) {
    const doPedido = (e: any) => e?.pedido_id === p[2] || (e?.substituidos ?? []).includes(p[2]);
    const daConversa = (e: any) => e?.conversation_id === p[2];
    const filtro = q.includes("->>'pedido_id'") ? doPedido : daConversa;
    return { rows: cron.filter((l) => l.contact_id === p[1] && l.payload?.source === p[3] && filtro(l.payload?.equipe)) };
  }
  if (q.includes("c01:retorno-equipe:existente")) return { rows: cron.filter((l) => l.id === p[1]) };
  if (q.includes("c01:retorno-equipe:job-do-pedido")) return { rows: jobs.filter((j) => j.pedido_id === p[2]) };
  if (q.includes("c01:retorno-equipe:recibo")) return { rows: [{ enviado_em: recibos[p[1]] ?? null }] };
  if (q.includes("c01:retorno-equipe:tirar-marca")) return { rows: [], rowCount: 1 };
  if (q.includes("c01:retorno-equipe:cancelar-disparado")) {
    for (const l of cron) if (l.payload?.equipe?.pedido_id === p[2]) l.cancel_reason ??= p[3];
    return { rows: [], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
});

function banco(o: { horasDesdeOLead?: number; escopos?: string[]; atribuidaA?: string | null; modo?: string | null; falhaEm?: string; negocios?: any[]; tagsDoContato?: string[] } = {}) {
  const tables: Record<string, any[]> = {
    conversations: [CONV, CONV_B].map((id) => ({
      id, organization_id: ORG, contact_id: "contato", channel_session_id: "s", is_group: false, assigned_to_user_id: o.atribuidaA ?? null,
      last_inbound_at: new Date(+AGORA - (o.horasDesdeOLead ?? 2) * 3_600_000).toISOString(),
    })),
    contacts: [{ id: "contato", organization_id: ORG, display_name: "Lead Teste", phone_number: "5511999990000", is_blocked: false, is_personal: false, is_anonymized: false, tags: o.tagsDoContato ?? [] }],
    crm_leads: o.negocios ?? [],
    api_tokens: [{ id: TOKEN, organization_id: ORG, name: "Chave Teste", scopes: o.escopos ?? ["mcp:read", "followups:person", `pessoa:${U.u2}`], revoked_at: null }],
    organizations: [{ id: ORG, visibility_mode: o.modo ?? "own_and_unassigned" }],
    user_organizations: [
      { organization_id: ORG, user_id: U.u1, role: "manager", revoked_at: null },
      { organization_id: ORG, user_id: U.u2, role: "manager", revoked_at: null },
      { organization_id: ORG, user_id: U.u3, role: "agent", revoked_at: null },
      { organization_id: ORG, user_id: U.u4, role: "viewer", revoked_at: null },
      { organization_id: ORG, user_id: U.u5, role: "agent", revoked_at: null },
    ],
  };
  return {
    from(table: string) {
      const filtros: Array<(r: any) => boolean> = [];
      const run = () => ({ data: (tables[table] ?? []).filter((r) => filtros.every((f) => f(r))), error: null });
      const q: any = {
        select: () => q,
        eq: (k: string, v: any) => (filtros.push((r) => r[k] === v), q),
        is: (k: string, v: any) => (filtros.push((r) => r[k] === v), q),
        contains: (k: string, v: any[]) => (filtros.push((r) => v.every((x) => r[k]?.includes(x))), q),
        limit: () => q,
        maybeSingle: async () => (o.falhaEm === table ? { data: null, error: { message: "leitura falhou" } } : { data: run().data[0] ?? null, error: null }),
        then: (ok: any, bad: any) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
  };
}

const ctx = (db: any, extra: Partial<McpContext> = {}) =>
  ({ supabase: db, organizationId: ORG, apiTokenId: TOKEN, role: "manager", actor: { type: "api_token", id: TOKEN }, requestId: "req", scopes: [], ...extra }) as unknown as McpContext;
const pedido = (x: Record<string, unknown> = {}) =>
  ({ conversation_id: CONV, quando: QUANDO, o_que_perguntar: "se olhou os planos com a família", se_aceitar_passar_para: "Priscila", substituir: false, confirmar: false, ...x }) as any;
const comoRetorno = (l: Linha) => ({ id: l.id, contactId: "contato", quando: l.next_run_at, prometidoPara: l.next_run_at, situacao: "agendado", motivo: "", promessa: null, canceladoEm: null, motivoDoCancelamento: null, origem: l.payload?.source ?? null });
const doMarina = (id = "marina") => ({ id, contactId: "contato", quando: QUANDO, prometidoPara: QUANDO, situacao: "agendado", motivo: "x", promessa: null, canceladoEm: null, motivoDoCancelamento: null, origem: null });

/** Prévia e confirmação, como o Claude da pessoa faz. */
async function agendarConfirmado(db: any, x: Record<string, unknown> = {}) {
  const previa: any = await agendar.handler(pedido(x), ctx(db));
  expect(previa.etapa, JSON.stringify(previa)).toBe("previa");
  const ok: any = await agendar.handler(pedido({ ...x, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
  return { previa, ok };
}

beforeEach(() => {
  vi.clearAllMocks();
  cron = [];
  jobs = [];
  recibos = {};
  chavesDaTrava = [];
  travaOcupada.valor = false;
  janela.mockReturnValue(null);
  pessoa.mockResolvedValue({ user_id: U.u2, nome: "Maria Luísa L. de Cerqueira" });
  roteia.mockResolvedValue({ config: { agentId: MARINA, operationMode: "automatic", pausedAt: null } });
  lista.mockImplementation(async () => ({ ok: true, retornos: cron.filter((l) => l.enabled && !l.cancelled_at).map(comoRetorno) }));
  // O agendador dublado grava a linha (com o pedido) como o real; na troca, como o real (`retorno-crm.ts`),
  // reescreve a MESMA linha com o pedido novo, e o pedido antigo deixa de existir em `pedido_id`.
  agenda.mockImplementation(async (_d: unknown, ref: { contactId: string }, input: any) => {
    const trocada = input.substituirRetornoId ? cron.find((l) => l.id === input.substituirRetornoId && l.enabled && !l.cancelled_at) : undefined;
    if (trocada) {
      const antes = comoRetorno(trocada);
      Object.assign(trocada, { next_run_at: input.prometidoPara, last_error: null, payload: { ...trocada.payload, source: input.source, equipe: input.equipe } });
      return { ok: true, retorno: comoRetorno(trocada), substituiu: antes };
    }
    const linha: Linha = { id: `r${cron.length + 1}`, contact_id: ref.contactId, enabled: true, cancelled_at: null, cancel_reason: null, last_error: null, next_run_at: input.prometidoPara, payload: { source: input.source, equipe: input.equipe, conversation_id: input.equipe.conversation_id } };
    cron.push(linha);
    return { ok: true, retorno: comoRetorno(linha) };
  });
  cancela.mockImplementation(async (_d: unknown, id: string) => {
    const l = cron.find((x) => x.id === id && x.enabled);
    if (!l) return { ok: false, codigo: "ja_encerrado" };
    l.enabled = false;
    l.cancelled_at = new Date().toISOString();
    return { ok: true };
  });
});

describe("crm_agendar_retorno_da_equipe: quem pode pedir", () => {
  it("recusa o agente de atendimento antes de qualquer leitura", async () => {
    const r: any = await agendar.handler(pedido(), ctx(banco(), { actor: { type: "ai_agent", agent_id: "a" } as any, role: "ai_operator" as any }));
    expect(r.recusa).toBe("so_pessoa");
    expect(pessoa).not.toHaveBeenCalled();
    expect(agenda).not.toHaveBeenCalled();
  });

  it("chave sem pessoa ativa é recusada (a concessão sozinha não basta)", async () => {
    pessoa.mockResolvedValue(null);
    const r: any = await agendar.handler(pedido(), ctx(banco({ escopos: ["mcp:read", "followups:person"] })));
    expect(r.recusa).toBe("chave_sem_pessoa");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("atendente sem alcance na conversa (de outra pessoa, modo padrão): recusa na prévia, na confirmação e no cancelamento", async () => {
    pessoa.mockResolvedValue({ user_id: U.u3, nome: "Maria Souza" });
    const db = banco({ atribuidaA: U.u5 });
    expect(((await agendar.handler(pedido(), ctx(db))) as any).recusa).toBe("sem_alcance");
    expect(((await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: "A".repeat(16) }), ctx(db))) as any).recusa).toBe("sem_alcance");
    expect(((await cancelar.handler({ conversation_id: CONV }, ctx(db))) as any).recusa).toBe("sem_alcance");
    expect(agenda).not.toHaveBeenCalled();
    expect(cancela).not.toHaveBeenCalled();
  });

  it("o alcance segue a visibilidade da empresa na hora: com 'all' a mesma atendente pode; a dela sempre pode", async () => {
    pessoa.mockResolvedValue({ user_id: U.u3, nome: "Maria Souza" });
    expect(((await agendar.handler(pedido(), ctx(banco({ atribuidaA: U.u5, modo: "all" })))) as any).etapa).toBe("previa");
    expect(((await agendar.handler(pedido(), ctx(banco({ atribuidaA: U.u3, modo: "own" })))) as any).etapa).toBe("previa");
    expect(((await agendar.handler(pedido(), ctx(banco({ atribuidaA: null, modo: "own" })))) as any).recusa).toBe("sem_alcance");
  });

  it("falha ao ler o alcance (empresa, pessoa ou conversa) não vira o modo padrão: recusa e nada muda", async () => {
    pessoa.mockResolvedValue({ user_id: U.u3, nome: "Maria Souza" });
    for (const falhaEm of ["organizations", "user_organizations", "conversations"]) {
      const db = banco({ atribuidaA: null, falhaEm });
      expect(((await agendar.handler(pedido(), ctx(db))) as any).recusa, falhaEm).toBe("alcance_indisponivel");
      expect(((await cancelar.handler({ conversation_id: CONV }, ctx(db))) as any).recusa, falhaEm).toBe("alcance_indisponivel");
    }
    // Lida com sucesso e vazia: o modo padrão vale (a conversa sem dono é vista pela atendente).
    expect(((await agendar.handler(pedido(), ctx(banco({ atribuidaA: null, modo: null })))) as any).etapa).toBe("previa");
    expect(agenda).not.toHaveBeenCalled();
    expect(cancela).not.toHaveBeenCalled();
  });

  it("perfil de leitura (viewer) não agenda", async () => {
    pessoa.mockResolvedValue({ user_id: U.u4, nome: "Leitor" });
    expect(((await agendar.handler(pedido(), ctx(banco()))) as any).recusa).toBe("sem_alcance");
  });
});

describe("crm_agendar_retorno_da_equipe: o pedido", () => {
  it("(c01.39) etiqueta não chamar no contato ou num negócio: não agenda", async () => {
    for (const db of [banco({ tagsDoContato: ["nao-contatar"] }), banco({ negocios: [{ organization_id: ORG, contact_id: "contato", tags: ["nao-contatar"] }] })]) {
      const r: any = await agendar.handler(pedido(), ctx(db));
      expect(r).toMatchObject({ recusa: "nao_contatar", nenhum_agendamento_realizado: true });
    }
    expect(agenda).not.toHaveBeenCalled();
  });

  it("fora das 24 h sem modelo: não agenda e explica", async () => {
    const r: any = await agendar.handler(pedido(), ctx(banco({ horasDesdeOLead: 30 })));
    expect(r).toMatchObject({ recusa: "precisa_modelo", nenhum_agendamento_realizado: true });
    expect(agenda).not.toHaveBeenCalled();
  });

  it("nome ambíguo: recusa com a lista de quem pode receber", async () => {
    const r: any = await agendar.handler(pedido({ se_aceitar_passar_para: "Maria" }), ctx(banco()));
    expect(r.recusa).toBe("pessoa_nao_encontrada");
    expect(r.pessoas_da_equipe).toContain("Priscila Lopes");
  });

  it("prévia não agenda; confirmação agenda UMA vez com o pedido inteiro, relê e diz agendado", async () => {
    const { previa, ok } = await agendarConfirmado(banco());
    expect(previa).toMatchObject({ nenhum_agendamento_realizado: true });
    expect(previa.se_o_cliente_aceitar).toContain("só com um sim a essa pergunta");
    expect(ok).toMatchObject({ etapa: "agendado", retorno_id: "r1" });
    expect(agenda).toHaveBeenCalledTimes(1);
    const [deps, ref, input] = agenda.mock.calls[0]!;
    expect(deps.horario).toMatchObject({ start: "08:00", end: "21:00" });
    expect(ref).toEqual({ contactId: "contato" });
    expect(input).toMatchObject({
      source: "equipe",
      equipe: { conversation_id: CONV, modo: "agente", agente_id: MARINA, pedido_por_user_id: U.u2, transferir_para_user_id: U.u1, transferir_para_nome: "Priscila Lopes", substitui_pedido_id: null },
    });
    // A Marina vem do roteador, como no disparo: sem mensagem do lead (sem classificar) e sem gravar decisão.
    expect(roteia.mock.calls[0]![2]).toMatchObject({ conversationId: CONV, channelSessionId: "s", inbound: false });
    await expect(roteia.mock.calls[0]![3].registrarDecisao()).resolves.toBeUndefined();
    expect(input.equipe.pedido_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("Marina pausada, assistida ou sem agente: recusa na prévia; trocada entre a prévia e a confirmação: o código não vale", async () => {
    for (const config of [null, { agentId: MARINA, operationMode: "automatic", pausedAt: "2026-11-18T00:00:00Z" }, { agentId: MARINA, operationMode: "assisted", pausedAt: null }]) {
      roteia.mockResolvedValue({ config });
      expect(((await agendar.handler(pedido(), ctx(banco()))) as any).recusa).toBe("marina_indisponivel");
    }
    roteia.mockResolvedValue({ config: { agentId: MARINA, operationMode: "automatic", pausedAt: null } });
    const db = banco();
    const previa: any = await agendar.handler(pedido(), ctx(db));
    roteia.mockResolvedValue({ config: { agentId: "66666666-6666-4666-8666-000000000002", operationMode: "automatic", pausedAt: null } });
    const r: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
    expect(r.recusa).toBe("previa_invalida");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("código errado não agenda", async () => {
    const r: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: "0000000000000000" }), ctx(banco()));
    expect(r.recusa).toBe("previa_invalida");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("confirmação repetida: o mesmo código é o mesmo pedido, nada novo é gravado", async () => {
    const db = banco();
    const { previa } = await agendarConfirmado(db);
    const de_novo: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
    expect(de_novo).toMatchObject({ etapa: "agendado", ja_estava_agendado: true, retorno_id: "r1" });
    expect(agenda).toHaveBeenCalledTimes(1);
  });

  it("confirmação atrasada depois do cancelamento: o pedido não renasce", async () => {
    const db = banco();
    const { previa } = await agendarConfirmado(db);
    expect(((await cancelar.handler({ conversation_id: CONV }, ctx(db))) as any).etapa).toBe("cancelado");
    const tarde: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
    expect(tarde.recusa).toBe("pedido_encerrado");
    expect(agenda).toHaveBeenCalledTimes(1);
  });

  it("remarcar o mesmo pedido depois de cancelado: a prévia nova dá outro código e agenda; o código antigo segue recusado", async () => {
    const db = banco();
    const primeiro = await agendarConfirmado(db);
    expect(((await cancelar.handler({ conversation_id: CONV }, ctx(db))) as any).etapa).toBe("cancelado");
    const segundo = await agendarConfirmado(db);
    expect(segundo.previa.codigo_de_confirmacao).not.toBe(primeiro.previa.codigo_de_confirmacao);
    expect(segundo.ok).toMatchObject({ etapa: "agendado", retorno_id: "r2" });
    const velho: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: primeiro.previa.codigo_de_confirmacao }), ctx(db));
    expect(velho.recusa).toBe("pedido_encerrado");
    expect(agenda).toHaveBeenCalledTimes(2);
  });

  it("fora das 8h às 21h de Brasília: a prévia já recusa, sem gravar nada", async () => {
    const real = (await vi.importActual<typeof import("@/lib/agent-engine/agent/janela-de-atendimento")>("@/lib/agent-engine/agent/janela-de-atendimento")).msAteAJanelaAbrir;
    janela.mockImplementation(real as any);
    const noite: any = await agendar.handler(pedido({ quando: "2030-01-10T22:30:00-03:00" }), ctx(banco()));
    expect(noite).toMatchObject({ recusa: "horario_nao_permitido", nenhum_agendamento_realizado: true });
    const manha: any = await agendar.handler(pedido({ quando: "2030-01-10T10:00:00-03:00" }), ctx(banco()));
    expect(manha.recusa).not.toBe("horario_nao_permitido");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("mesmo assunto e hora com OUTRA pessoa de destino: não é o mesmo pedido (pede substituir)", async () => {
    const db = banco();
    await agendarConfirmado(db);
    const r: any = await agendar.handler(pedido({ se_aceitar_passar_para: "Ana Paula" }), ctx(db));
    expect(r.recusa).toBe("ja_existe_retorno");
    const igual: any = await agendar.handler(pedido(), ctx(db));
    expect(igual).toMatchObject({ etapa: "agendado", ja_estava_agendado: true });
    expect(agenda).toHaveBeenCalledTimes(1);
  });

  it("substituir: a confirmação troca o retorno da prévia e registra qual pedido ela substitui", async () => {
    const db = banco();
    await agendarConfirmado(db);
    const antigo = cron[0]!.payload.equipe.pedido_id;
    const { ok } = await agendarConfirmado(db, { se_aceitar_passar_para: "Ana Paula", substituir: true });
    expect(ok).toMatchObject({ etapa: "agendado", retorno_id: "r1" });
    const [, , input] = agenda.mock.calls[1]!;
    expect(input).toMatchObject({ substituirRetornoId: "r1", equipe: { substitui_pedido_id: antigo, substituidos: [antigo], transferir_para_nome: "Ana Paula" } });
  });

  it("confirmação antiga depois da troca (e do cancelamento da troca): o pedido trocado não renasce", async () => {
    const db = banco();
    const { previa } = await agendarConfirmado(db);
    await agendarConfirmado(db, { se_aceitar_passar_para: "Ana Paula", substituir: true });
    // A troca ainda viva: a confirmação antiga não diz "agendado" por ela.
    const durante: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
    expect(durante.recusa).toBe("pedido_encerrado");
    expect(((await cancelar.handler({ conversation_id: CONV }, ctx(db))) as any).etapa).toBe("cancelado");
    const depois: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
    expect(depois.recusa).toBe("pedido_encerrado");
    expect(agenda).toHaveBeenCalledTimes(2);
  });

  it("confirmação repetida só diz 'já agendado' com o pedido inteiro igual, na conversa informada", async () => {
    const db = banco();
    const { previa } = await agendarConfirmado(db);
    const repetir = (x: Record<string, unknown>) => agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao, ...x }), ctx(db)) as Promise<any>;
    expect((await repetir({ conversation_id: CONV_B })).recusa).toBe("retorno_noutra_conversa");
    expect((await repetir({ se_aceitar_passar_para: "Ana Paula" })).recusa).toBe("ja_existe_retorno");
    expect((await repetir({ o_que_perguntar: "outro assunto" })).recusa).toBe("ja_existe_retorno");
    expect(await repetir({})).toMatchObject({ etapa: "agendado", ja_estava_agendado: true, retorno_id: "r1" });
    expect(agenda).toHaveBeenCalledTimes(1);
  });

  it("duas conversas do mesmo contato: o retorno de uma não é trocado nem confirmado pela outra", async () => {
    const db = banco();
    await agendarConfirmado(db);
    const r: any = await agendar.handler(pedido({ conversation_id: CONV_B, substituir: true }), ctx(db));
    expect(r.recusa).toBe("retorno_noutra_conversa");
    expect(agenda).toHaveBeenCalledTimes(1);
    expect(cron[0]!.enabled).toBe(true);
  });

  it("o agendador recusa a conversa (outra é a atual do contato): não diz agendado e não grava nada", async () => {
    agenda.mockRejectedValueOnce(new Error(CONVERSA_DIFERENTE));
    const { ok } = await agendarConfirmado(banco());
    expect(ok.recusa).toBe("conversa_diferente");
    expect(cancela).not.toHaveBeenCalled();
    expect(cron).toEqual([]);
  });

  it("mensagem com hora marcada pela tela não é chamada de retorno da Marina (revisão c01.38, N6a)", async () => {
    lista.mockResolvedValue({ ok: true, retornos: [{ ...doMarina("agendada"), origem: "c01_agendada" }] });
    const r: any = await agendar.handler(pedido(), ctx(banco()));
    expect(r.recusa).toBe("mensagem_agendada");
    expect(r.mensagem).toContain("mensagem agendada pela equipe");
    expect(r.mensagem).not.toContain("Marina");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("retorno marcado pela própria Marina não é trocado", async () => {
    lista.mockResolvedValue({ ok: true, retornos: [doMarina()] });
    expect(((await agendar.handler(pedido({ substituir: true }), ctx(banco()))) as any).recusa).toBe("retorno_da_marina");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("fora das 24 h com modelo: guarda o conteúdo aprovado e o destino; modelo diferente muda o pedido", async () => {
    const preparado = (texto: string) => ({
      modelo: { name: "retomada", language: "pt_BR", contract_hash: "h1" },
      snapshot: { valores: { "1": "Lead" }, destinatario: "5511999990000" },
      sessao: { id: SESSAO },
      mensagem: { corpo: texto },
    });
    preparar.mockResolvedValue(preparado("Olá, Lead! Podemos retomar?"));
    const db = banco({ horasDesdeOLead: 30 });
    const { ok } = await agendarConfirmado(db, { modelo: { nome: "retomada", idioma: "pt_BR", valores: { "1": "Lead" } } });
    expect(ok.etapa).toBe("agendado");
    const equipe = agenda.mock.calls[0]![2].equipe;
    expect(equipe).toMatchObject({ modo: "modelo", modelo: { nome: "retomada", destino: "5511999990000", channel_session_id: SESSAO } });
    expect(equipe.modelo.conteudo).toContain("Podemos retomar?");
    // O mesmo modelo com outro texto aprovado (mesmo contrato de parâmetros) não é o mesmo pedido.
    preparar.mockResolvedValue(preparado("Olá, Lead! Texto editado."));
    const r: any = await agendar.handler(pedido({ modelo: { nome: "retomada", idioma: "pt_BR", valores: { "1": "Lead" } } }), ctx(db));
    expect(r.recusa).toBe("ja_existe_retorno");
  });
});

describe("crm_cancelar_retorno_da_equipe", () => {
  it("antes do disparo: desmarca, tira a marca DESTE pedido, sob a trava do contato, e diz que nada saiu", async () => {
    const db = banco();
    await agendarConfirmado(db);
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(db));
    expect(r).toMatchObject({ etapa: "cancelado", nenhum_envio_realizado: true });
    expect(cancela).toHaveBeenCalledWith(expect.anything(), "r1", expect.anything());
    expect(chavesDaTrava).toEqual([`callback:${ORG}:contato`]);
    const tirou = sql.mock.calls.find(([q]) => q.includes("c01:retorno-equipe:tirar-marca"));
    expect(tirou![1]).toEqual([ORG, CONV, "c01_retorno_equipe", cron[0]!.payload.equipe.pedido_id]);
  });

  it("cancelar de novo o que já foi desmarcado antes do disparo: não diz que o disparo começou", async () => {
    const db = banco();
    await agendarConfirmado(db);
    await cancelar.handler({ conversation_id: CONV }, ctx(db));
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(db));
    expect(r).toMatchObject({ etapa: "cancelado", nenhum_envio_realizado: true });
  });

  it("só a conversa pedida: cancelar na outra conversa do contato não toca neste retorno", async () => {
    const db = banco();
    await agendarConfirmado(db);
    const r: any = await cancelar.handler({ conversation_id: CONV_B }, ctx(db));
    expect(r.etapa).toBe("nada_a_cancelar");
    expect(cancela).not.toHaveBeenCalled();
    expect(cron[0]!.enabled).toBe(true);
  });

  it("depois do envio (recibo do job): diz que já saiu, desfaz a passagem e marca o pedido como cancelado", async () => {
    const db = banco();
    await agendarConfirmado(db);
    const pid = cron[0]!.payload.equipe.pedido_id;
    cron[0]!.enabled = false; // o disparo já pegou a linha
    jobs = [{ id: "job-1", status: "done", pedido_id: pid }];
    recibos = { "job-1": "2026-11-18T13:00:07.000Z" };
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(db));
    expect(r.etapa).toBe("ja_enviado");
    expect(r).not.toHaveProperty("nenhum_envio_realizado");
    expect(cron[0]!.cancel_reason).toMatch(/Cancelado por/);
    expect(sql.mock.calls.some(([q]) => q.includes("c01:retorno-equipe:tirar-marca"))).toBe(true);
  });

  it("disparo em curso sem recibo: não afirma que nada saiu", async () => {
    const db = banco();
    await agendarConfirmado(db);
    cron[0]!.enabled = false;
    jobs = [{ id: "job-1", status: "running", attempts: 1, pedido_id: cron[0]!.payload.equipe.pedido_id }];
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(db));
    expect(r.etapa).toBe("cancelado_sem_confirmacao_do_envio");
  });

  it("tentativa que falhou e voltou à fila (pending com tentativa): não afirma que nada saiu; na fila sem tentativa, nada saiu", async () => {
    const db = banco();
    await agendarConfirmado(db);
    cron[0]!.enabled = false;
    const pid = cron[0]!.payload.equipe.pedido_id;
    jobs = [{ id: "job-1", status: "pending", attempts: 1, pedido_id: pid }];
    expect(((await cancelar.handler({ conversation_id: CONV }, ctx(db))) as any).etapa).toBe("cancelado_sem_confirmacao_do_envio");
    jobs = [{ id: "job-1", status: "pending", attempts: 0, pedido_id: pid }];
    expect(await cancelar.handler({ conversation_id: CONV }, ctx(db))).toMatchObject({ etapa: "cancelado", nenhum_envio_realizado: true });
  });

  it("disparo que terminou registrado como não enviado: cancelado, nenhum envio", async () => {
    const db = banco();
    await agendarConfirmado(db);
    cron[0]!.enabled = false;
    cron[0]!.last_error = "nao_enviado:comprou";
    jobs = [{ id: "job-1", status: "done", pedido_id: cron[0]!.payload.equipe.pedido_id }];
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(db));
    expect(r).toMatchObject({ etapa: "cancelado", nenhum_envio_realizado: true });
  });

  it("trava do contato ocupada (o envio está saindo): não muda nada e pede para conferir em seguida", async () => {
    const db = banco();
    await agendarConfirmado(db);
    travaOcupada.valor = true;
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(db));
    expect(r.recusa).toBe("em_envio");
    expect(cancela).not.toHaveBeenCalled();
    expect(cron[0]!.enabled).toBe(true);
  });

  it("não toca no retorno da própria Marina", async () => {
    lista.mockResolvedValue({ ok: true, retornos: [doMarina()] });
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(banco()));
    expect(r.etapa).toBe("nada_a_cancelar");
    expect(cancela).not.toHaveBeenCalled();
  });
});
