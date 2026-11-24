/**
 * (C01, c01.38, revisão N6b) A entrada do cliente (`message.received`) libera a mensagem agendada pela
 * equipe na hora, pela mesma porta que cancela os fluxos ao responder. Se falhar, o fluxo segue.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EventRow } from "@/lib/event-log/dispatcher";

const POOL = { pool: "dublê" };
const cancelar = vi.fn(async (_pool: unknown, _org: string, _contato: string) => 1);
vi.mock("@/lib/followup/c01-mensagem-agendada", () => ({
  cancelarAgendadasPorRespostaC01: (pool: unknown, org: string, contato: string) =>
    cancelar(pool, org, contato),
}));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => POOL }));
vi.mock("@/lib/channels/desativado", () => ({ canalDoEventoDesativado: async () => false }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/followup/reactivity", () => ({
  applyReactivityEvent: async () => ({ matched: true, reacted: 0 }),
  createSupabaseReactivityClient: () => ({}),
}));
vi.mock("@/lib/followup/aplicar-inbound", () => ({
  aplicarTextoNosFollowups: async () => undefined,
  textoDoPayloadInbound: () => "oi",
}));

import { followupReactivityHandler } from "@/lib/followup/reactivity.handler";

const evento = (event_type = "message.received") =>
  ({
    id: "evt-1",
    organization_id: "org-1",
    event_type,
    entity_kind: "message",
    entity_id: "msg-1",
    payload: {
      message_id: "msg-1",
      conversation_id: "conv-1",
      contact_id: "contato-1",
      direction: "inbound",
    },
    metadata: {},
    consumed_by: [],
    attempts: 0,
  }) as unknown as EventRow;

beforeEach(() => cancelar.mockClear());

describe("mensagem agendada × cliente que escreve", () => {
  it("message.received cancela a agendada do contato", async () => {
    const r = await followupReactivityHandler.handle(evento());
    expect(r.status).toBe("ok");
    expect(cancelar).toHaveBeenCalledWith(POOL, "org-1", "contato-1");
  });

  it("falha no cancelamento não derruba o fluxo", async () => {
    cancelar.mockRejectedValueOnce(new Error("banco fora"));
    expect((await followupReactivityHandler.handle(evento())).status).toBe("ok");
    expect(cancelar).toHaveBeenCalledTimes(1);
  });

  it("passagem para a equipe não é resposta do cliente", async () => {
    await followupReactivityHandler.handle(evento("ai.handoff_triggered"));
    expect(cancelar).not.toHaveBeenCalled();
  });
});
