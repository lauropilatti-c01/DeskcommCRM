import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
const { createMcpServer } = await import("@/lib/mcp/server");
async function listar(scopes: string[]) {
  const server = createMcpServer(
    {
      organizationId: "org",
      role: "agent",
      actor: { type: "api_token", id: "token" },
      apiTokenId: "token",
      scopes,
    },
    "teste",
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "teste", version: "1" });
  await client.connect(a);
  const result = await client.listTools();
  await client.close();
  return result.tools.map((t) => t.name);
}
describe("concessão individual do envio no servidor MCP real", () => {
  it.each([true, false])("criar e messages:write não anunciam envio; pessoa=%s", async (pessoa) => {
    expect(
      await listar([
        "mcp:read",
        "mcp:write",
        "messages:write",
        "meta_templates:write",
        ...(pessoa ? ["pessoa:teste"] : []),
      ]),
    ).not.toContain("crm_enviar_modelo_meta");
  });
  it("concessão específica anuncia a ferramenta", async () => {
    expect(await listar(["mcp:read", "messages:write", "meta_templates:send"])).toContain(
      "crm_enviar_modelo_meta",
    );
  });
});
