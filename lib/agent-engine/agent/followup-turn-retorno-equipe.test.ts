import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobRow } from "../queue/queue";
import type * as InboundTurn from "./inbound-turn";
import { RetornoDaEquipeBarradoError } from "@/lib/followup/c01-retorno-cancelado";
const h = vi.hoisted(() => ({
  conferir: vi.fn(),
  marca: vi.fn(),
  modelo: vi.fn(),
  naoEnviado: vi.fn(),
  resultado: vi.fn(),
  send: vi.fn(),
  agent: vi.fn(),
  comOferta: vi.fn(),
  semOferta: vi.fn(),
  guard: vi.fn(),
  resolve: vi.fn(),
  trava: vi.fn(),
  recibos: [] as (string | null)[],
}));
vi.mock("@/lib/followup/retorno-da-equipe", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  conferirRetornoDaEquipeNoEnvio: h.conferir,
  gravarMarcaDoRetorno: h.marca,
  modeloNaHora: h.modelo,
  registrarNaoEnviado: h.naoEnviado,
  registrarResultadoDoRetorno: h.resultado,
}));
vi.mock("@/lib/leads/fonte-financeira", () => ({ lerSituacaoFinanceira: h.comOferta }));
vi.mock("@/lib/leads/fonte-financeira-sem-oferta", () => ({ lerSituacaoFinanceiraSemOferta: h.semOferta }));
vi.mock("./inbound-turn", async (original) => ({ ...(await original<typeof InboundTurn>()), runAgentTurn: h.agent }));
vi.mock("./resolve-turn-agent", async (original) => ({ ...(await original<Record<string, unknown>>()), resolveConversationTurn: h.resolve }));
vi.mock("../db/trava-de-efeito", async (original) => ({ ...(await original<Record<string, unknown>>()), comTravaDeEfeito: h.trava }));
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
  requireCurrentServiceBoundary: vi.fn(async () => {}),
  guardServiceEffect: vi.fn(),
}));
import { createFollowupTurnHandler } from "./followup-turn";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const org = id(1),
  contact = id(2),
  conversation = id(3),
  channel = id(4),
  agente = id(50),
  pedidoId = id(70);
const now = new Date("2026-11-18T13:00:00Z");
const RECIBO = "2026-11-18T13:00:07.000Z";
const pedido = (modo: "agente" | "modelo") => ({
  pedido_id: pedidoId,
  conversation_id: conversation,
  pedido_por_user_id: id(8),
  substitui_pedido_id: null,
  pedido_por_nome: "Maria",
  o_que_perguntar: "se olhou os planos com a família",
  transferir_para_user_id: id(9),
  transferir_para_nome: "Priscila Lopes",
  modo,
  agente_id: agente,
  modelo: modo === "modelo" ? { nome: "m", idioma: "pt_BR", valores: {}, contrato: "h", channel_session_id: channel, conteudo: "{}", destino: "55" } : null,
  agendado_em: "2026-11-17T19:00:00-03:00",
});
const travaDb = { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) };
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
      conversation_id: conversation,
      c01_send_attempts: ["x"],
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
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes("from conversations c")) return { rows: [{ channel_session_id: channel, archived_at: null, canal_desativado: null }], rowCount: 1 };
    if (sql.includes("from organizations")) return { rows: [{ timezone: "America/Sao_Paulo" }], rowCount: 1 };
    if (/insert\s+into\s+cron_jobs/i.test(sql)) return { rows: [{ id: "novo" }], rowCount: 1 };
    if (sql.includes("c01:retorno-equipe:recibo")) {
      const r = h.recibos.length > 1 ? h.recibos.shift()! : (h.recibos[0] ?? null);
      return { rows: [{ enviado_em: r }], rowCount: 1 };
    }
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
const naoEnviou = (motivo: string) =>
  expect(h.naoEnviado).toHaveBeenCalledWith(expect.anything(), { organizationId: org, contactId: contact }, expect.objectContaining({ pedido_id: pedidoId }), motivo);
beforeEach(() => {
  vi.clearAllMocks();
  h.recibos = [null, RECIBO];
  h.send.mockResolvedValue({ kind: "sent" });
  h.guard.mockImplementation(async (args) => ({ status: "sent", outcome: await args.send(args.body), trace: [] }));
  h.resolve.mockResolvedValue({ config: { agentId: agente, operationMode: "automatic", pausedAt: null } });
  h.trava.mockImplementation(async (_pool: unknown, _chave: string, fn: (t: unknown) => Promise<unknown>) => ({
    ocupado: false,
    resultado: await fn({ db: travaDb, conferir: vi.fn(async () => {}), signal: new AbortController().signal }),
  }));
  h.marca.mockResolvedValue(true);
});

describe("(C01) disparo do retorno pedido pela equipe", () => {
  it("dentro das 24 h: fixa o agente, a Marina escreve, e a marca nasce do RECIBO deste envio, sob a trava do contato", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    const s = setup();
    await s.run();
    expect(h.resolve).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ inbound: false, jobId: s.job.id }), expect.anything());
    expect(s.query.mock.calls.some(([sql, p]) => String(sql).includes("c01:retorno-equipe:fixar-agente") && (p as unknown[])[2] === agente)).toBe(true);
    expect(h.conferir).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: org, contactId: contact, conversationId: conversation },
      { equipe: s.job.payload.equipe, promised_at: now.toISOString() },
      now,
      expect.any(Function),
      agente,
    );
    expect(h.agent).toHaveBeenCalledTimes(1);
    expect(h.agent.mock.calls[0]![4]).toMatchObject({ resolvedAgent: { config: { agentId: agente } } });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.trava).toHaveBeenCalledWith(expect.anything(), `callback:${org}:${contact}`, expect.any(Function));
    expect(h.marca).toHaveBeenCalledWith(travaDb, { organizationId: org, contactId: contact, conversationId: conversation }, expect.objectContaining({
      retorno_id: pedidoId,
      enviado_em: RECIBO,
      transferir_para_user_id: id(9),
      transferir_para_nome: "Priscila Lopes",
    }));
    expect(h.resultado).toHaveBeenCalledWith(travaDb, { organizationId: org, contactId: contact }, pedidoId, `enviado:${RECIBO}`);
    expect(h.naoEnviado).not.toHaveBeenCalled();
  });

  it("sem recibo deste job (nada saiu, ou só outra mensagem na conversa): não enviado e sem marca", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    h.recibos = [null];
    await setup().run();
    naoEnviou("sem_recibo");
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("repetição depois de um envio com recibo: não envia de novo, só conclui", async () => {
    h.recibos = [RECIBO];
    await setup().run();
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.marca).toHaveBeenCalledTimes(1);
  });

  it("Marina (o agente da conversa) pausada ou no assistido: não envia, sem consultar mais nada", async () => {
    for (const config of [{ agentId: agente, operationMode: "automatic", pausedAt: "2026-11-18T12:00:00Z" }, { agentId: agente, operationMode: "assisted", pausedAt: null }, null]) {
      vi.clearAllMocks();
      h.recibos = [null, RECIBO];
      h.resolve.mockResolvedValue({ config });
      await setup().run();
      naoEnviou("marina_pausada");
      expect(h.conferir).not.toHaveBeenCalled();
      expect(h.agent).not.toHaveBeenCalled();
    }
  });

  it("fora das 24 h: só o modelo reconferido na hora, sem IA", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("modelo") });
    h.modelo.mockResolvedValue({ body: "Olá, tudo bem?", modelo: { name: "m", language: "pt_BR", values: {} } });
    await setup("modelo").run();
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ conversationId: conversation, template: { name: "m", language: "pt_BR", values: {} } }));
    expect(h.marca).toHaveBeenCalledTimes(1);
  });

  it("modelo mudou desde o pedido (texto, contrato ou aprovação): não envia nada", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("modelo") });
    h.modelo.mockResolvedValue(null);
    await setup("modelo").run();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.agent).not.toHaveBeenCalled();
    naoEnviou("modelo_mudou");
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("conferência barrou: registra o motivo, sem IA e sem envio", async () => {
    h.conferir.mockResolvedValue({ tipo: "nao_enviar", motivo: "comprou" });
    await setup().run();
    naoEnviou("comprou");
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("barrado no último ponto do envio (compra ou resposta no meio): não enviado com o motivo real", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    h.agent.mockRejectedValue(new RetornoDaEquipeBarradoError("comprou"));
    h.recibos = [null];
    await setup().run();
    naoEnviou("comprou");
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("barrado no último ponto para esperar a compra: reagenda o mesmo pedido e registra o adiamento", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    h.agent.mockRejectedValue(new RetornoDaEquipeBarradoError("compra_em_coleta", new Date(+now + 5 * 60_000)));
    h.recibos = [null];
    const s = setup();
    await s.run();
    naoEnviou("adiado:compra_em_coleta");
    expect(s.query.mock.calls.some(([sql]) => String(sql).includes("reschedule_of"))).toBe(true);
    expect(h.marca).not.toHaveBeenCalled();
  });

  it("compra ainda sem resposta: reagenda o mesmo pedido COM o agente fixado, sem as tentativas, e registra o adiamento", async () => {
    h.conferir.mockResolvedValue({ tipo: "adiar", ate: new Date(+now + 5 * 60_000), motivo: "compra_sem_resposta" });
    const s = setup();
    await s.run();
    const novo = s.query.mock.calls.find(([sql, p]) => /insert\s+into\s+cron_jobs/i.test(String(sql)) && JSON.stringify(p).includes("reschedule_of"));
    expect(novo).toBeDefined();
    const payload = JSON.stringify(novo![1]);
    expect(payload).toContain(pedidoId);
    expect(payload).toContain(`"equipe_agente_id":"${agente}"`);
    expect(payload).not.toContain("c01_send_attempts");
    expect(h.agent).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    naoEnviou("adiado:compra_sem_resposta");
  });

  it("primeiro disparo, nova tentativa ou retomada: o roteador escolhendo outro agente que não a Marina autorizada não escreve; ela segue", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    const outro = setup();
    // Primeiro disparo (nada fixado no job): o pedido autorizou outra Marina.
    (outro.job.payload as { equipe: Record<string, unknown> }).equipe.agente_id = id(51);
    await outro.run();
    naoEnviou("agente_mudou");
    expect(h.agent).not.toHaveBeenCalled();
    expect(outro.query.mock.calls.some(([sql]) => String(sql).includes("c01:retorno-equipe:fixar-agente"))).toBe(false);
    vi.clearAllMocks();
    h.recibos = [null, RECIBO];
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    const mesmo = setup();
    (mesmo.job.payload as Record<string, unknown>).equipe_agente_id = agente;
    await mesmo.run();
    expect(h.agent).toHaveBeenCalledTimes(1);
  });

  it("trava do contato ocupada ao concluir: falha para a fila tentar de novo (o recibo evita reenvio)", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: pedido("agente") });
    h.trava.mockResolvedValue({ ocupado: true });
    await expect(setup().run()).rejects.toThrow(/trava do contato ocupada/);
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
