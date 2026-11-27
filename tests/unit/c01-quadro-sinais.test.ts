/**
 * C01 — a leitura em lote do quadro da Inbox (`lib/inbox/c01-quadro-sinais.ts`).
 * Client real do Supabase com `fetch` falso: prova filtros e respostas sem banco.
 */
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { listConversationsHandler } from "@/app/api/v1/conversations/_handler";
import { colunaDoQuadro, sinaisDaConversa } from "@/lib/inbox/c01-quadro";
import { comSinaisDoQuadro } from "@/lib/inbox/c01-quadro-sinais";
import { listConversationsQuerySchema } from "@/lib/schemas";
import type { Conversation } from "@/lib/types/messaging";

type Tabelas = Record<string, unknown[] | { erro: string }>;

function clienteFalso(tabelas: Tabelas) {
  const urls: URL[] = [];
  const sb = createClient("http://localhost", "chave-ficticia", {
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        const r = tabelas[url.pathname.split("/").pop()!] ?? [];
        if ("erro" in r) return new Response(JSON.stringify({ message: r.erro }), { status: 400 });
        return new Response(JSON.stringify(r), { headers: { "Content-Type": "application/json" } });
      },
    },
  });
  const da = (tabela: string) => urls.filter((u) => u.pathname.endsWith(`/${tabela}`)).map((u) => u.searchParams);
  return { sb, da };
}

const conversa = (id: string, contact_id: string) => ({ id, contact_id, organization_id: "empresa" }) as Conversation;
const negocio = (o: Record<string, unknown>) => ({
  organization_id: "empresa",
  pipeline_id: "funil",
  status: "open",
  last_activity_at: "2026-11-20T10:00:00Z",
  created_at: "2026-11-01T10:00:00Z",
  tags: [],
  retorno: null,
  crm_pipelines: { name: "Vendas Petrobras" },
  ...o,
});

describe("sinais do quadro, em lote", () => {
  it("uma consulta por tabela, todas com o filtro da organização e só os contatos da página", async () => {
    const { sb, da } = clienteFalso({});
    await comSinaisDoQuadro(sb, "empresa", [conversa("c1", "p1"), conversa("c2", "p1"), conversa("c3", "p2")]);
    for (const tabela of ["crm_leads", "followup_enrollments", "cron_jobs"]) {
      const chamadas = da(tabela);
      expect(chamadas).toHaveLength(1);
      expect(chamadas[0]!.get("organization_id")).toBe("eq.empresa");
      expect(chamadas[0]!.get("contact_id")).toBe("in.(p1,p2)");
    }
    const leads = da("crm_leads")[0]!;
    expect(leads.get("crm_pipelines.name")).toBe('in.(Vendas Petrobras,"Vendas Petrobras (laboratório)")');
    expect(leads.get("crm_pipelines.is_archived")).toBe("eq.false");
    expect(leads.get("select")).toContain("crm_stages!crm_leads_stage_id_fkey(name)");
    expect(da("followup_enrollments")[0]!.get("status")).toBe("in.(active,waiting_reply)");
    const r = da("cron_jobs")[0]!;
    expect([r.get("kind"), r.get("job_kind"), r.get("enabled"), r.get("cancelled_at")]).toEqual([
      "eq.at", "eq.followup_turn", "eq.true", "is.null",
    ]);
  });

  it("etapa do negócio aberto, ganho fica fechado, dois abertos empatados não adivinham", async () => {
    const { sb } = clienteFalso({
      crm_leads: [
        negocio({ id: "n1", contact_id: "p1", crm_stages: { name: "Em negociação" }, retorno: "2026-11-26", tags: ["aguardando-pagamento"] }),
        negocio({ id: "n0", contact_id: "p1", status: "lost", crm_stages: { name: "Perdido" } }),
        negocio({ id: "n2", contact_id: "p2", status: "won", crm_stages: { name: "Ganho" } }),
        negocio({ id: "n3", contact_id: "p3", crm_stages: { name: "Novo" } }),
        negocio({ id: "n4", contact_id: "p3", crm_stages: { name: "Qualificado" } }),
      ],
      cron_jobs: [{ contact_id: "p1", next_run_at: "2026-11-25T13:00:00Z" }],
    });
    const [c1, c2, c3, c4] = await comSinaisDoQuadro(sb, "empresa", [
      conversa("c1", "p1"), conversa("c2", "p2"), conversa("c3", "p3"), conversa("c4", "p4"),
    ]);
    expect(c1!.c01_quadro).toMatchObject({
      etapa: "Em negociação", fechado: false, etiquetas_do_negocio: ["aguardando-pagamento"],
      retornos: ["2026-11-25T13:00:00Z", "2026-11-26"],
    });
    expect(c2!.c01_quadro).toMatchObject({ etapa: "Ganho", fechado: true, retornos: [] });
    expect(c3!.c01_quadro).toMatchObject({ etapa: null, fechado: false });
    expect(c4!.c01_quadro).toMatchObject({ etapa: null, fechado: false, acompanhamento: false });
  });

  it("acompanhamento vale para a conversa que ele indica, ou para todas do contato quando não indica", async () => {
    const { sb } = clienteFalso({
      followup_enrollments: [
        { contact_id: "p1", conversation_id: "c1" },
        { contact_id: "p2", conversation_id: null },
      ],
    });
    const r = await comSinaisDoQuadro(sb, "empresa", [
      conversa("c1", "p1"), conversa("c1-outro-canal", "p1"), conversa("c2", "p2"),
    ]);
    expect(r.map((c) => c.c01_quadro?.acompanhamento)).toEqual([true, false, true]);
  });

  it("inscrição de Pagamento leva o cartão para Aguardando Pagamento; a de Controle, não (c01.39)", async () => {
    const { sb, da } = clienteFalso({
      followup_enrollments: [
        { contact_id: "p1", conversation_id: "c1", followup_flow_versions: { tipo: "pagamento" } },
        { contact_id: "p2", conversation_id: "c2", followup_flow_versions: { tipo: "controle" } },
        { contact_id: "p3", conversation_id: "c3", followup_flow_versions: null },
      ],
    });
    const r = await comSinaisDoQuadro(sb, "empresa", [conversa("c1", "p1"), conversa("c2", "p2"), conversa("c3", "p3")]);
    expect(r.map((c) => [c.c01_quadro?.acompanhamento, c.c01_quadro?.acompanhamento_de_pagamento])).toEqual([
      [true, true], [true, false], [true, false],
    ]);
    expect(r.map((c) => colunaDoQuadro(sinaisDaConversa(c), new Date("2026-11-24T14:00:00Z")))).toEqual([
      "aguardando_pagamento", "follow_up", "follow_up",
    ]);
    expect(da("followup_enrollments")[0]!.get("select")).toContain(
      "followup_flow_versions(tipo:graph->settings->c01_acompanhamento->>kind)",
    );
  });

  it("linha de um contato fora da página não vira cartão nem sinal", async () => {
    const { sb } = clienteFalso({
      crm_leads: [negocio({ id: "x", contact_id: "de-outra-empresa", crm_stages: { name: "Novo" } })],
    });
    const r = await comSinaisDoQuadro(sb, "empresa", [conversa("c1", "p1")]);
    expect(r).toHaveLength(1);
    expect(r[0]!.c01_quadro?.etapa).toBeNull();
  });

  it("uma leitura que falha não derruba a lista: as conversas saem sem os sinais", async () => {
    const { sb } = clienteFalso({ cron_jobs: { erro: "permission denied" } });
    const r = await comSinaisDoQuadro(sb, "empresa", [conversa("c1", "p1")]);
    expect(r).toEqual([conversa("c1", "p1")]);
  });

  it("no handler: a Inbox recebe os sinais da página; as ferramentas da IA (sem `inbox`) não pedem nada a mais", async () => {
    const pagina = [{ id: "c1", contact_id: "p1", organization_id: "empresa", last_message_at: "2026-11-24T10:00:00Z" }];
    const comInbox = clienteFalso({ conversations: pagina, crm_leads: [negocio({ id: "n1", contact_id: "p1", crm_stages: { name: "Novo" } })] });
    const ctx = { actor: { type: "user" as const, id: "pessoa" }, organization_id: "empresa", requestId: "teste" };
    const q = listConversationsQuerySchema.parse({ limit: 10 });
    const r = await listConversationsHandler(comInbox.sb, ctx, q, { podeLerCasos: false });
    expect(r.conversations[0]!.c01_quadro?.etapa).toBe("Novo");
    expect(comInbox.da("conversations")[0]!.get("organization_id")).toBe("eq.empresa");

    const semInbox = clienteFalso({ conversations: pagina });
    const r2 = await listConversationsHandler(semInbox.sb, ctx, q);
    expect(r2.conversations[0]!.c01_quadro).toBeUndefined();
    expect(semInbox.da("crm_leads")).toHaveLength(0);
  });
});
