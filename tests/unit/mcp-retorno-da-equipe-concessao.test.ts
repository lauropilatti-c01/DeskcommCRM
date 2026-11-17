import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
const { createMcpServer } = await import("@/lib/mcp/server");
async function listar(scopes: string[]) {
  const server = createMcpServer(
    { organizationId: "org", role: "manager", actor: { type: "api_token", id: "token" }, apiTokenId: "token", scopes },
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
const FERRAMENTAS = ["crm_agendar_retorno_da_equipe", "crm_cancelar_retorno_da_equipe"];
describe("(C01) retorno pedido pela equipe: concessão individual no servidor MCP real", () => {
  it("escrita, envio de modelo e vínculo de pessoa não anunciam o retorno", async () => {
    const nomes = await listar(["mcp:read", "mcp:write", "messages:write", "meta_templates:send", "pessoa:teste"]);
    for (const f of FERRAMENTAS) expect(nomes).not.toContain(f);
  });
  it("a concessão `followups:person` anuncia as duas ferramentas", async () => {
    const nomes = await listar(["mcp:read", "followups:person"]);
    for (const f of FERRAMENTAS) expect(nomes).toContain(f);
  });
});
