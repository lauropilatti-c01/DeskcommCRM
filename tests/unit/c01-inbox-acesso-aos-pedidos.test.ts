import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  role: "agent",
  requireRole: vi.fn(),
  listar: vi.fn(),
}));

vi.mock("@/lib/auth/server", () => ({ loadAuthUser: async () => ({ id: "pessoa" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "pessoa" } } }) } }),
}));
vi.mock("@/lib/auth/require-role", () => ({
  orgAtivaDaApi: async () => ({ ok: true, org: { orgId: "empresa", role: auth.role } }),
  requireRole: auth.requireRole,
}));
vi.mock("@/app/api/v1/conversations/_handler", () => ({ listConversationsHandler: auth.listar }));
vi.mock("@/lib/users/com-nome-do-atendente", () => ({ comNomeDoAtendente: async () => [] }));

import { GET } from "@/app/api/v1/conversations/route";

describe("a Inbox só lê os títulos de Casos com a mesma autorização do seu detalhe", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.listar.mockResolvedValue({ conversations: [], has_more: false, cursor: null });
  });

  it.each([
    ["agent", true, "empresa", true],
    ["manager", true, "empresa", true],
    ["manager", false, "empresa", false],
    ["manager", true, "outra", false],
    ["viewer", true, "empresa", false],
  ])("papel %s, acesso %s, organização %s → %s", async (role, aceita, org, esperado) => {
    auth.role = String(role);
    auth.requireRole.mockResolvedValue({ ok: aceita, org: { orgId: org } });
    const resposta = await GET(new NextRequest("http://localhost/api/v1/conversations?pedidos_da_equipe=true"));
    expect(resposta.status).toBe(200);
    expect(auth.listar.mock.calls[0]?.[3]).toEqual({ podeLerCasos: esperado });
    if (role === "viewer") expect(auth.requireRole).not.toHaveBeenCalled();
    else expect(auth.requireRole).toHaveBeenCalledWith("agent", expect.objectContaining({ resource: "agent_cases" }));
  });
});
