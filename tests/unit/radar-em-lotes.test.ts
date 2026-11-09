import type { SupabaseClient } from "@supabase/supabase-js";
import { expect, it } from "vitest";

import { carregaRadarDeRisco } from "@/lib/leads/radar-de-risco";
import { IDS_POR_LOTE } from "@/lib/supabase/em-lotes";

/**
 * O radar com 393 contatos (o tamanho que derrubou a agenda na produção em 09/11):
 * follow-ups, conversas e nomes vêm em lotes, e uma falha de lote derruba a
 * leitura em vez de mostrar negócio em voo como abandono.
 */
const ORG = "org-1";
const AGORA = new Date("2026-11-09T06:00:00.000Z");
const HA_MUITO = "2026-10-01T12:00:00.000Z";
const contatos = Array.from({ length: 393 }, (_, n) => `c${String(n).padStart(3, "0")}`);
const ULTIMO = contatos.at(-1)!;

type Linha = Record<string, unknown>;

function banco(falhar?: string) {
  const maiorIn: Record<string, number> = {};
  const tabelas: Record<string, Linha[]> = {
    crm_leads: contatos.map((c) => ({
      id: `l-${c}`, organization_id: ORG, status: "open", title: "Negócio", pipeline_id: "p1",
      contact_id: c, owner_user_id: null, owner_kind: null, owner_agent_id: null, stage_id: null,
      last_activity_at: HA_MUITO, created_at: HA_MUITO,
    })),
    contacts: contatos.map((c) => ({ id: c, organization_id: ORG, name: `Pessoa ${c}`, display_name: null })),
    cron_jobs: [
      { contact_id: ULTIMO, organization_id: ORG, kind: "at", enabled: true, next_run_at: "2026-11-10T12:00:00.000Z" },
    ],
    organizations: [{ id: ORG, settings: {} }],
  };
  const from = (tabela: string) => {
    let linhas = [...(tabelas[tabela] ?? [])];
    const resposta = () =>
      falhar === tabela ? { data: null, error: { message: "fetch failed" } } : { data: linhas, error: null };
    const chain = {
      select: () => chain,
      eq: (col: string, val: unknown) => ((linhas = linhas.filter((l) => l[col] === val)), chain),
      is: (col: string, val: unknown) => ((linhas = linhas.filter((l) => (l[col] ?? null) === val)), chain),
      in: (col: string, vals: unknown[]) => {
        maiorIn[tabela] = Math.max(maiorIn[tabela] ?? 0, vals.length);
        linhas = linhas.filter((l) => vals.includes(l[col]));
        return chain;
      },
      gt: (col: string, val: unknown) => ((linhas = linhas.filter((l) => String(l[col] ?? "") > String(val))), chain),
      not: () => chain,
      order: () => chain,
      limit: () => chain,
      single: async () => ({ data: linhas[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: linhas[0] ?? null, error: null }),
      then: (res: (v: unknown) => unknown) => Promise.resolve(resposta()).then(res),
    };
    return chain;
  };
  return { db: { from } as unknown as SupabaseClient, maiorIn };
}

it("radar com 393 contatos: nenhum in() passa do lote, follow-up não vira abandono, nome aparece", async () => {
  const { db, maiorIn } = banco();
  const radar = await carregaRadarDeRisco(db, { organizationId: ORG, now: AGORA, limit: 500 });
  for (const t of ["cron_jobs", "conversations", "contacts", "calendar_appointments"]) {
    expect(maiorIn[t], t).toBeLessThanOrEqual(IDS_POR_LOTE);
  }
  const ultimo = radar.items.find((l) => l.contact_id === ULTIMO);
  expect(ultimo?.risk).toBe("em_voo");
  expect(ultimo?.in_flight).toBe(true);
  expect(ultimo?.contact_name).toBe(`Pessoa ${ULTIMO}`);
  expect(radar.items.find((l) => l.contact_id === contatos[0])?.risk).toBe("critico");
});

it("falha num lote de follow-ups derruba a leitura em vez de mostrar abandono", async () => {
  const { db } = banco("cron_jobs");
  await expect(carregaRadarDeRisco(db, { organizationId: ORG, now: AGORA })).rejects.toThrow("radar_query_failed");
});
