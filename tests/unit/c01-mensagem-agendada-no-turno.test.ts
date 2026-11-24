/**
 * (C01, c01.38) O job da mensagem com hora marcada vai direto para o envio da equipe:
 * nenhum turno de IA, nenhuma consulta do retorno da Marina antes dele.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { JobRow } from "@/lib/agent-engine/queue/queue";

const enviarAgendadaDoJobC01 = vi.fn(async () => "enviado");
vi.mock("@/lib/followup/c01-mensagem-agendada", () => ({ enviarAgendadaDoJobC01 }));
const runAgentTurn = vi.fn(async () => undefined);
vi.mock("@/lib/agent-engine/agent/inbound-turn", async (original) => ({
  ...(await original<typeof import("@/lib/agent-engine/agent/inbound-turn")>()),
  runAgentTurn,
}));

let criarHandler: typeof import("@/lib/agent-engine/agent/followup-turn").createFollowupTurnHandler;
beforeAll(async () => {
  ({ createFollowupTurnHandler: criarHandler } = await import("@/lib/agent-engine/agent/followup-turn"));
}, 60_000);

const job = {
  id: "job-1",
  organization_id: "org-1",
  contact_id: "lead-1",
  kind: "followup_turn",
  payload: {
    source: "c01_agendada",
    reason: "Mensagem agendada pela equipe",
    conversation_id: "conversa-1",
    service_boundary: { organization_id: "org-1", contact_id: "lead-1", conversation_id: "conversa-1", service_revision: 1, demanda_id: null, demanda_revision: null },
    c01_agendada: { id: "11111111-1111-4111-8111-111111111111", conversation_id: "conversa-1", texto: "Oi" },
  },
  status: "running",
  attempts: 1,
  max_attempts: 5,
} as unknown as JobRow;

describe("followup_turn da mensagem agendada", () => {
  it("chama só o envio da equipe, com o job e o relógio do worker", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const clock = () => new Date("2026-11-24T20:10:00Z");
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await criarHandler({ log, clock } as never)(job, { query } as never, { workerId: "w1" });
    expect(enviarAgendadaDoJobC01).toHaveBeenCalledTimes(1);
    expect(enviarAgendadaDoJobC01).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "job-1", contact_id: "lead-1" }), clock);
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith("mensagem agendada pela equipe", { job_id: "job-1", desfecho: "enviado" });
  });
});
