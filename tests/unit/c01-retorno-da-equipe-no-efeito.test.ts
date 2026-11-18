/**
 * (C01, -c01.34) RETORNO PEDIDO PELA EQUIPE NO ÚLTIMO PONTO DO ENVIO.
 *
 * A conferência do disparo roda antes da IA; entre ela e a saída para o WhatsApp o lead pode comprar,
 * responder, a Marina pode ser pausada ou a pessoa pode cancelar. A porta comum de envio
 * (`comEnvioAcompanhamentoC01` + `assertAcompanhamentoC01Supabase`, a mesma do retorno comercial)
 * reconhece o pedido da equipe pelo job, segura a trava do contato e refaz a conferência com o agente
 * fixado no job. Barrado: o envio não acontece e o erro diz o motivo (terminal ou com hora para tentar).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ conferir: vi.fn(), trava: vi.fn(), conferiuTrava: vi.fn() }));
vi.mock("@/lib/followup/retorno-da-equipe", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  conferirRetornoDaEquipeNoEnvio: h.conferir,
}));
vi.mock("@/lib/agent-engine/db/trava-de-efeito", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  comTravaDeEfeito: h.trava,
}));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({ pool: "falso" }) }));

import { assertAcompanhamentoC01Supabase, comEnvioAcompanhamentoC01 } from "@/lib/followup/c01-acompanhamento-runtime";
import { RetornoDaEquipeBarradoError } from "@/lib/followup/c01-retorno-cancelado";

const org = "11111111-1111-4111-8111-111111111111";
const contact = "22222222-2222-4222-8222-222222222222";
const conversation = "33333333-3333-4333-8333-333333333333";
const agente = "44444444-4444-4444-8444-444444444444";
const context = { organizationId: org, contactId: contact, jobId: "job" };
const travaDb = { query: vi.fn() };
function supabase(payload: Record<string, unknown>) {
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { payload }, error: null }) };
  return { from: vi.fn(() => q) } as never;
}
const equipe = { source: "equipe", equipe: { pedido_id: "p" }, promised_at: "2026-11-18T13:00:00Z", conversation_id: conversation, equipe_agente_id: agente };

/** O envio de verdade: a porta conferindo no último ponto e, se passar, "saindo". */
async function enviar(payload: Record<string, unknown>) {
  const sb = supabase(payload);
  const saiu = vi.fn();
  await comEnvioAcompanhamentoC01(sb, context, org, async () => {
    await assertAcompanhamentoC01Supabase(sb, context, org, new Date("2026-11-18T13:00:00Z"));
    saiu();
  });
  return saiu;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.trava.mockImplementation(async (_p: unknown, chave: string, fn: (t: unknown) => Promise<unknown>) => ({
    ocupado: false,
    resultado: await fn({ db: travaDb, conferir: h.conferiuTrava, signal: new AbortController().signal, chave }),
  }));
});

describe("(C01, -c01.34) retorno da equipe no último ponto do envio", () => {
  it("tudo certo: confere sob a trava do contato, com o agente fixado no job, e sai", async () => {
    h.conferir.mockResolvedValue({ tipo: "enviar", pedido: {} });
    const saiu = await enviar(equipe);
    expect(saiu).toHaveBeenCalledTimes(1);
    expect(h.trava).toHaveBeenCalledWith(expect.anything(), `callback:${org}:${contact}`, expect.any(Function));
    expect(h.conferiuTrava).toHaveBeenCalled();
    expect(h.conferir).toHaveBeenCalledWith(
      travaDb,
      { organizationId: org, contactId: contact, conversationId: conversation },
      { equipe: equipe.equipe, promised_at: equipe.promised_at },
      expect.any(Date),
      expect.any(Function),
      agente,
    );
  });

  it("comprou, respondeu, Marina pausada ou cancelado no meio: não sai, erro terminal com o motivo", async () => {
    for (const motivo of ["comprou", "lead_respondeu_antes", "marina_pausada", "cancelado"]) {
      h.conferir.mockResolvedValueOnce({ tipo: "nao_enviar", motivo });
      const saiu = vi.fn();
      const sb = supabase(equipe);
      const erro = await comEnvioAcompanhamentoC01(sb, context, org, async () => {
        await assertAcompanhamentoC01Supabase(sb, context, org);
        saiu();
      }).catch((e: unknown) => e);
      expect(erro).toBeInstanceOf(RetornoDaEquipeBarradoError);
      expect(erro).toMatchObject({ motivo, terminal: true });
      expect(saiu).not.toHaveBeenCalled();
    }
  });

  it("compra ainda em coleta: não sai e devolve a hora para tentar de novo", async () => {
    const ate = new Date("2026-11-18T13:05:00Z");
    h.conferir.mockResolvedValue({ tipo: "adiar", ate, motivo: "compra_em_coleta" });
    const erro = await enviar(equipe).catch((e: unknown) => e);
    expect(erro).toMatchObject({ motivo: "compra_em_coleta", ate, terminal: false });
  });

  it("sem o agente fixado no job, a conferência recebe null (e não sai: nenhum agente ativo confere)", async () => {
    h.conferir.mockResolvedValue({ tipo: "nao_enviar", motivo: "marina_pausada" });
    const { equipe_agente_id: _sem, ...semAgente } = equipe;
    await enviar(semAgente).catch(() => undefined);
    expect(h.conferir.mock.calls[0]![5]).toBeNull();
  });

  it("trava do contato ocupada (cancelamento em curso): não sai e a fila tenta de novo", async () => {
    h.trava.mockResolvedValue({ ocupado: true });
    const erro = await enviar(equipe).catch((e: unknown) => e);
    expect(erro).toMatchObject({ code: "c01_acompanhamento_ocupado" });
    expect(h.conferir).not.toHaveBeenCalled();
  });

  it("job sem pedido da equipe e sem retorno comercial: nada muda (sem trava, sem conferência)", async () => {
    const saiu = await enviar({ reason: "outro" });
    expect(saiu).toHaveBeenCalledTimes(1);
    expect(h.trava).not.toHaveBeenCalled();
    expect(h.conferir).not.toHaveBeenCalled();
  });
});
