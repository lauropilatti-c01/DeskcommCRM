/* eslint-disable @typescript-eslint/no-explicit-any -- dublê do banco e do agendador, sem rede */
import { beforeEach, describe, expect, it, vi } from "vitest";

const pessoa = vi.fn();
const agenda = vi.fn();
const cancela = vi.fn();
const lista = vi.fn();
const sql = vi.fn();
vi.mock("@/lib/comercial-operacoes/consultas", () => ({ pessoaDaChave: (...a: any[]) => pessoa(...a) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({ query: (...a: any[]) => sql(...a) }) }));
vi.mock("@/lib/followup/retorno-crm", () => ({
  agendaRetornoNoCrm: (...a: any[]) => agenda(...a),
  cancelaRetornoNoCrm: (...a: any[]) => cancela(...a),
  listaRetornosNoCrm: (...a: any[]) => lista(...a),
}));
vi.mock("./_users", () => ({
  resolveUserNames: async (_s: unknown, ids: string[]) =>
    new Map(ids.map((id) => [id, ({ u1: "Priscila Lopes", u2: "Maria Luísa L. de Cerqueira", u3: "Maria Souza" } as any)[id] ?? null])),
}));

import { crmAgendarRetornoDaEquipe as agendar, crmCancelarRetornoDaEquipe as cancelar } from "./retorno-da-equipe";
import type { McpContext } from "../types";

const ORG = "22222222-2222-4222-8222-222222222222",
  CONV = "33333333-3333-4333-8333-333333333333",
  TOKEN = "44444444-4444-4444-8444-444444444444";
const AGORA = new Date();
const QUANDO = new Date(Math.ceil((+AGORA + 3 * 3_600_000) / 60_000) * 60_000).toISOString();

function banco(ultimaDoLeadHorasAtras = 2, escopos = ["mcp:read", "followups:person", "pessoa:u2"]) {
  const tables: Record<string, any[]> = {
    conversations: [{ id: CONV, organization_id: ORG, contact_id: "contato", channel_session_id: "s", is_group: false, last_inbound_at: new Date(+AGORA - ultimaDoLeadHorasAtras * 3_600_000).toISOString() }],
    contacts: [{ id: "contato", organization_id: ORG, display_name: "Lead Teste", phone_number: "5511999990000", is_blocked: false, is_personal: false, is_anonymized: false }],
    api_tokens: [{ id: TOKEN, organization_id: ORG, name: "Chave Teste", scopes: escopos, revoked_at: null }],
    user_organizations: [
      { organization_id: ORG, user_id: "u1", role: "manager", revoked_at: null },
      { organization_id: ORG, user_id: "u2", role: "manager", revoked_at: null },
      { organization_id: ORG, user_id: "u3", role: "agent", revoked_at: null },
      { organization_id: ORG, user_id: "u4", role: "viewer", revoked_at: null },
    ],
    cron_jobs: [{ id: "novo", organization_id: ORG, payload: { conversation_id: CONV } }],
  };
  const db = {
    from(table: string) {
      const filtros: Array<(r: any) => boolean> = [];
      const run = () => ({ data: (tables[table] ?? []).filter((r) => filtros.every((f) => f(r))), error: null });
      const q: any = {
        select: () => q,
        eq: (k: string, v: any) => (filtros.push((r) => r[k] === v), q),
        is: (k: string, v: any) => (filtros.push((r) => r[k] === v), q),
        maybeSingle: async () => ({ data: run().data[0] ?? null, error: null }),
        then: (ok: any, bad: any) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
  };
  return { tables, db };
}

const ctx = (db: any, extra: Partial<McpContext> = {}) =>
  ({ supabase: db, organizationId: ORG, apiTokenId: TOKEN, role: "manager", actor: { type: "api_token", id: TOKEN }, requestId: "req", scopes: [], ...extra }) as unknown as McpContext;
const pedido = (x: Record<string, unknown> = {}) =>
  ({ conversation_id: CONV, quando: QUANDO, o_que_perguntar: "se olhou os planos com a família", se_aceitar_passar_para: "Priscila", substituir: false, confirmar: false, ...x }) as any;
const vivo = (x: Record<string, unknown>) => ({ id: "r1", contactId: "contato", quando: QUANDO, prometidoPara: QUANDO, situacao: "agendado", motivo: "", promessa: null, canceladoEm: null, motivoDoCancelamento: null, origem: "equipe", ...x });

beforeEach(() => {
  vi.clearAllMocks();
  pessoa.mockResolvedValue({ user_id: "u2", nome: "Maria Luísa L. de Cerqueira" });
  lista.mockResolvedValue({ ok: true, retornos: [] });
  sql.mockResolvedValue({ rowCount: 0, rows: [] });
});

describe("crm_agendar_retorno_da_equipe", () => {
  it("recusa o agente de atendimento antes de qualquer leitura", async () => {
    const r: any = await agendar.handler(pedido(), ctx(banco().db, { actor: { type: "ai_agent", agent_id: "a" } as any, role: "ai_operator" as any }));
    expect(r.recusa).toBe("so_pessoa");
    expect(pessoa).not.toHaveBeenCalled();
    expect(agenda).not.toHaveBeenCalled();
  });

  it("chave sem vínculo e sem a concessão é recusada", async () => {
    pessoa.mockResolvedValue(null);
    const r: any = await agendar.handler(pedido(), ctx(banco(2, ["mcp:read", "mcp:write"]).db));
    expect(r.recusa).toBe("chave_sem_pessoa");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("fora das 24 h sem modelo: não agenda e explica", async () => {
    const r: any = await agendar.handler(pedido(), ctx(banco(30).db));
    expect(r).toMatchObject({ recusa: "precisa_modelo", nenhum_agendamento_realizado: true });
    expect(agenda).not.toHaveBeenCalled();
  });

  it("nome ambíguo ou de quem não atende: recusa com a lista de quem pode receber", async () => {
    const r: any = await agendar.handler(pedido({ se_aceitar_passar_para: "Maria" }), ctx(banco().db));
    expect(r.recusa).toBe("pessoa_nao_encontrada");
    expect(r.pessoas_da_equipe).toEqual(["Priscila Lopes", "Maria Luísa L. de Cerqueira", "Maria Souza"]);
  });

  it("prévia não agenda; confirmação com o código agenda UMA vez, relê e diz agendado", async () => {
    const { db } = banco();
    const previa: any = await agendar.handler(pedido(), ctx(db));
    expect(previa).toMatchObject({ etapa: "previa", nenhum_agendamento_realizado: true, se_o_cliente_aceitar: "a conversa passa para Priscila Lopes" });
    expect(agenda).not.toHaveBeenCalled();
    agenda.mockResolvedValue({ ok: true, retorno: vivo({ id: "novo" }) });
    lista.mockResolvedValueOnce({ ok: true, retornos: [] }).mockResolvedValueOnce({ ok: true, retornos: [vivo({ id: "novo" })] });
    const ok: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
    expect(ok).toMatchObject({ etapa: "agendado", retorno_id: "novo" });
    expect(agenda).toHaveBeenCalledTimes(1);
    const [deps, ref, input] = agenda.mock.calls[0]!;
    expect(deps.horario).toMatchObject({ start: "08:00", end: "21:00" });
    expect(ref).toEqual({ contactId: "contato" });
    expect(input).toMatchObject({ source: "equipe", equipe: { modo: "agente", transferir_para_user_id: "u1", transferir_para_nome: "Priscila Lopes", pedido_por_nome: "Maria Luísa L. de Cerqueira" } });
  });

  it("código errado não agenda", async () => {
    const r: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: "0000000000000000" }), ctx(banco().db));
    expect(r.recusa).toBe("previa_invalida");
    expect(agenda).not.toHaveBeenCalled();
  });

  it("repetir o mesmo pedido não cria outro retorno", async () => {
    lista.mockResolvedValue({ ok: true, retornos: [vivo({ motivo: "Pedido de Maria Luísa L. de Cerqueira: se olhou os planos com a família" })] });
    const r: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: "X" }), ctx(banco().db));
    expect(r).toMatchObject({ etapa: "agendado", ja_estava_agendado: true, retorno_id: "r1" });
    expect(agenda).not.toHaveBeenCalled();
  });

  it("retorno da própria Marina não é trocado; outro da equipe só com substituir", async () => {
    lista.mockResolvedValue({ ok: true, retornos: [vivo({ origem: null, motivo: "x" })] });
    expect(((await agendar.handler(pedido(), ctx(banco().db))) as any).recusa).toBe("retorno_da_marina");
    lista.mockResolvedValue({ ok: true, retornos: [vivo({ motivo: "outro assunto" })] });
    expect(((await agendar.handler(pedido(), ctx(banco().db))) as any).recusa).toBe("ja_existe_retorno");
    expect(((await agendar.handler(pedido({ substituir: true }), ctx(banco().db))) as any).etapa).toBe("previa");
  });

  it("agendado em outra conversa do contato: desfaz na hora e não diz agendado", async () => {
    const { db, tables } = banco();
    tables.cron_jobs![0].payload.conversation_id = "outra";
    const previa: any = await agendar.handler(pedido(), ctx(db));
    agenda.mockResolvedValue({ ok: true, retorno: vivo({ id: "novo" }) });
    const r: any = await agendar.handler(pedido({ confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }), ctx(db));
    expect(r.recusa).toBe("conversa_diferente");
    expect(cancela).toHaveBeenCalledWith(expect.anything(), "novo", expect.anything());
  });
});

describe("crm_cancelar_retorno_da_equipe", () => {
  it("desmarca o retorno da equipe e tira a passagem combinada, sem enviar", async () => {
    lista.mockResolvedValueOnce({ ok: true, retornos: [vivo({})] }).mockResolvedValueOnce({ ok: true, retornos: [] });
    cancela.mockResolvedValue({ ok: true, retorno: vivo({ situacao: "cancelado" }) });
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(banco().db));
    expect(r).toMatchObject({ etapa: "cancelado", nenhum_envio_realizado: true });
    expect(sql.mock.calls[0]![0]).toContain("metadata - $3");
  });

  it("não toca no retorno da própria Marina", async () => {
    lista.mockResolvedValue({ ok: true, retornos: [vivo({ origem: null })] });
    const r: any = await cancelar.handler({ conversation_id: CONV }, ctx(banco().db));
    expect(r.etapa).toBe("nada_a_cancelar");
    expect(cancela).not.toHaveBeenCalled();
  });
});
