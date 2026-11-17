import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobRow } from "../queue/queue";
import type * as InboundTurn from "./inbound-turn";
const h = vi.hoisted(() => ({
  conferir: vi.fn(),
  marca: vi.fn(),
  modelo: vi.fn(),
  naoEnviado: vi.fn(),
  send: vi.fn(),
  agent: vi.fn(),
  comOferta: vi.fn(),
  semOferta: vi.fn(),
  guard: vi.fn(),
  saiu: { valor: true },
}));
vi.mock("@/lib/followup/retorno-da-equipe", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  conferirRetornoDaEquipeNoEnvio: h.conferir,
  gravarMarcaDoRetorno: h.marca,
  modeloNaHora: h.modelo,
  registrarNaoEnviado: h.naoEnviado,
}));
vi.mock("@/lib/leads/fonte-financeira", () => ({ lerSituacaoFinanceira: h.comOferta }));
vi.mock("@/lib/leads/fonte-financeira-sem-oferta", () => ({ lerSituacaoFinanceiraSemOferta: h.semOferta }));
vi.mock("./inbound-turn", async (original) => ({ ...(await original<typeof InboundTurn>()), runAgentTurn: h.agent }));
vi.mock("../guardrails/before-send", () => ({ runBeforeSend: h.guard }));
vi.mock("./human-handoff", () => ({ isLeadInHandoff: vi.fn(async () => false) }));
vi.mock("../edge/crm/get-lead-context", () => ({
  getLeadContext: vi.fn(async () => ({
    ok: true,
    context: { contact: { is_blocked: false } },
    lgpd: { isAnonymized: false, isProspecting: false, legalBasis: {} },
  })),
}));
vi.mock("@/lib/atendimento/fronteira-server", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requireCurrentServiceBoundary: vi.fn(),
  guardServiceEffect: vi.fn(),
}));
import { createFollowupTurnHandler } from "./followup-turn";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1),
  contact = id(2),
  conversation = id(3),
  channel = id(4);
const now = new Date("2026-11-18T13:00:00Z");
const pedido = (modo: "agente" | "modelo") => ({
  pedido_por_nome: "Maria",
  o_que_perguntar: "se olhou os planos com a família",
  transferir_para_user_id: id(9),
  transferir_para_nome: "Priscila Lopes",
  modo,
  modelo: modo === "modelo" ? { nome: "m", idioma: "pt_BR", valores: {}, contrato: "h", channel_session_id: channel } : null,
  agendado_em: "2026-11-17T19:00:00-03:00",
});
function setup(modo: "agente" | "modelo" = "agente") {
  const job = {
    id: id(7),
    organization_id: org,
    contact_id: contact,
    kind: "followup_turn",
    source_event_id: null,
    payload: {
      source: "equipe",
      equipe: pedido(modo),
      promised_at: now.toISOString(),
      service_boundary: { organization_id: org, contact_id: contact, conversation_id: conversation, service_revision: 1, demanda_id: null, demanda_revision: null },
    },
    status: "running",
    priority: 100,
    run_after: now,
    last_error: null,
    created_at: now,
    attempts: 1,
    max_attempts: 3,
    locked_by: "test",
    locked_at: now,
  } as JobRow;
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("from conversations c")) return { rows: [{ channel_session_id: channel, archived_at: null, canal_desativado: null }], rowCount: 1 };
    if (sql.includes("from organizations")) return { rows: [{ timezone: "America/Sao_Paulo" }], rowCount: 1 };
    if (/insert\s+into\s+cron_jobs/i.test(sql)) return { rows: [{ id: "novo" }], rowCount: 1 };
    if (sql.includes("c01:retorno-equipe:saiu")) return { rows: h.saiu.valor ? [{}] : [], rowCount: h.saiu.valor ? 1 : 0 };
    return { rows: [], rowCount: 0 };
  });
  const deps = {
    clock: () => now,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    knobs: {},
    crmCfg: {},
    llmCfg: {},
    channel: () => ({ send: h.send }),
  };
  return { job, query, run: () => createFollowupTurnHandler(deps as never)(job, { query } as never, { workerId: "test" }) };
}
beforeEach(() => {
  vi.clearAllMocks();
  h.saiu.valor = true;
  h.send.mockResolvedValue({ kind: "sent" });
  h.guard.mockImplementation(async (args) => ({ status: "sent", outcome: await args.send(args.body), trace: [] }));
});

describe("(C01) disparo do retorno pedido pela equipe", () => {
  it("dentro das 24 h: a Marina escreve guiada pelo pedido e, saindo a mensagem, deixa a marca da passagem", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    const s = setup();
    await s.run();
    expect(h.conferir).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: org, contactId: contact, conversationId: conversation, channelSessionId: channel },
      { equipe: s.job.payload.equipe, promised_at: now.toISOString() },
      now,
      expect.any(Function),
    );
    expect(h.agent).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.marca).toHaveBeenCalledWith(expect.anything(), { organizationId: org, conversationId: conversation }, expect.objectContaining({
      retorno_id: s.job.id,
      enviado_em: now.toISOString(),
      transferir_para_user_id: id(9),
      transferir_para_nome: "Priscila Lopes",
    }));
    expect(h.naoEnviado).not.toHaveBeenCalled();
  });

  it("a Marina não mandou nada: fica como não enviado e sem marca", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    h.saiu.valor = false;
    await setup().run();
    expect(h.naoEnviado).toHaveBeenCalledWith(expect.anything(), { organizationId: org, contactId: contact }, expect.anything(), "marina_nao_enviou");
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("fora das 24 h: só o modelo reconferido na hora, sem IA", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("modelo") });
    h.modelo.mockResolvedValue({ body: "Olá, tudo bem?", modelo: { name: "m", language: "pt_BR", values: {} } });
    await setup("modelo").run();
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ conversationId: conversation, template: { name: "m", language: "pt_BR", values: {} } }));
    expect(h.marca).toHaveBeenCalledTimes(1);
  });

  it("modelo mudou desde o pedido: não envia nada", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("modelo") });
    h.modelo.mockResolvedValue(null);
    await setup("modelo").run();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.naoEnviado).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "modelo_mudou");
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("conferência barrou: registra o motivo, sem IA e sem envio", async () => {
    h.conferir.mockResolvedValue({ tipo: "nao_enviar", motivo: "comprou" });
    await setup().run();
    expect(h.naoEnviado).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "comprou");
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("compra ainda sem resposta: reagenda o mesmo pedido, sem enviar", async () => {
    h.conferir.mockResolvedValue({ tipo: "adiar", ate: new Date(+now + 5 * 60_000), motivo: "compra_sem_resposta" });
    const s = setup();
    await s.run();
    expect(s.query.mock.calls.some(([sql, p]) => String(sql).includes("reschedule_of") && (p as unknown[])[2] === s.job.id)).toBe(true);
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.naoEnviado).not.toHaveBeenCalled();
  });

  it("consulta de compra: com produto da oferta e sem produto", async () => {
    h.conferir.mockResolvedValue({ tipo: "nao_enviar", motivo: "comprou" });
    await setup().run();
    const ler = h.conferir.mock.calls[0]![4] as (x: { leadId: string; productKey: string | null; now: Date }) => unknown;
    await ler({ leadId: "n", productKey: "petrobras", now });
    await ler({ leadId: "n", productKey: null, now });
    expect(h.comOferta).toHaveBeenCalledWith(expect.objectContaining({ organizationId: org, contactId: contact, leadId: "n", productKey: "petrobras" }));
    expect(h.semOferta).toHaveBeenCalledWith(expect.objectContaining({ leadId: "n", productKey: null, finalidade: "sem_oferta" }));
  });
});
