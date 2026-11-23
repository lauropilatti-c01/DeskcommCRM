import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { listConversationsQuerySchema } from "@/lib/schemas";
import { listConversationsHandler } from "@/app/api/v1/conversations/_handler";

async function parametrosDaLista(podeLerCasos: boolean) {
  const urls: URL[] = [];
  const sb = createClient("http://localhost", "chave-ficticia", {
    global: {
      fetch: async (input) => {
        urls.push(new URL(String(input)));
        return new Response("[]", { headers: { "Content-Type": "application/json" } });
      },
    },
  });

  await listConversationsHandler(sb, {
    actor: { type: "user", id: "pessoa" }, organization_id: "empresa", requestId: "teste",
  }, listConversationsQuerySchema.parse({ limit: 10 }), { podeLerCasos });

  return urls.find(u => u.pathname.endsWith("/conversations"))!.searchParams;
}

describe("pendências no cartão da Inbox", () => {
  it("a consulta aninha só o último recibo humano e os pedidos abertos, sem cortar a página", async () => {
    const p = await parametrosDaLista(true);
    expect(p.get("organization_id")).toBe("eq.empresa");
    expect(p.get("respostas.organization_id")).toBe("eq.empresa");
    expect(p.get("pedidos.organization_id")).toBe("eq.empresa");
    expect(p.get("respostas.direction")).toBe("eq.outbound");
    expect(p.get("respostas.status")).toBe("in.(sent,delivered,read)");
    expect(p.get("respostas.metadata->>campaign_id")).toBe("is.null");
    expect(p.get("respostas.type")).toBe("not.in.(reaction,system)");
    expect(p.get("respostas.revoked_at")).toBe("is.null");
    expect(p.getAll("respostas.or").join(" ")).toContain("sent_via.eq.user");
    expect(p.get("respostas.order")).toBe("sent_at.desc");
    expect(p.get("respostas.limit")).toBe("1");
    expect(p.get("pedidos.status")).toBe("eq.awaiting_human");
    expect(p.get("pedidos.limit")).toBeNull();
    expect(p.get("pedidos.order")).toBe("opened_at.asc,id.asc");
    expect(p.get("select")).toContain("agent_cases_conversation_id_fkey(id,title)");
    expect(p.get("limit")).toBe("11");
    expect(p.get("select")).not.toContain("!inner");
  });

  it("sem autorização de Casos, não pede IDs nem títulos ao banco", async () => {
    const p = await parametrosDaLista(false);
    expect(p.get("select")).not.toContain("agent_cases");
    expect(p.has("pedidos.organization_id")).toBe(false);
    expect(p.get("respostas.organization_id")).toBe("eq.empresa");
  });
});
