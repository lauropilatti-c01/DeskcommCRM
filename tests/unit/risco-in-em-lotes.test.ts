import { expect, it } from "vitest";

import { protecaoAgendaSupabase } from "@/lib/agenda/protecao-followup";
import { calculaBucketsAtuais } from "@/lib/leads/risk-seed";
import { IDS_POR_LOTE } from "@/lib/supabase/em-lotes";

/**
 * Lista grande no `in` derrubava o vigia de risco: o PostgREST ecoa a consulta no
 * Content-Location e, com 393 contatos, a resposta passava do limite de 16 KB de
 * cabeçalho do fetch do Node (UND_ERR_HEADERS_OVERFLOW, produção, 09/11 00h15).
 * Aqui: nenhum `in` de contatos passa do lote, e o resultado não perde ninguém.
 */
const ORG = "org";
const AGORA = new Date("2026-11-09T06:00:00Z");
const contatos = Array.from({ length: 393 }, (_, n) => `c${String(n).padStart(3, "0")}`);
const ULTIMO = contatos.at(-1)!;

function duble(opcoes: { falharCronJobs?: boolean } = {}) {
  const lotes: Record<string, string[][]> = {};
  const db = {
    from(tabela: string) {
      let lote: string[] = [];
      let cursor = "";
      const q = {
        select: () => q,
        eq: () => q,
        gt: (col: string, v: string) => {
          if (col === "id") cursor = v;
          return q;
        },
        order: () => q,
        limit: () => q,
        in: (col: string, v: string[]) => {
          if (col === "contact_id") {
            lote = v;
            (lotes[tabela] ??= []).push(v);
          }
          return q;
        },
        single: async () => ({ data: { settings: {} }, error: null }),
        then: (resolve: (v: unknown) => unknown) => {
          let r: unknown = { data: [], error: null };
          if (tabela === "crm_leads")
            r = {
              data: contatos.map((c) => ({
                id: `l-${c}`,
                stage_id: null,
                contact_id: c,
                last_activity_at: "2026-10-01T00:00:00Z",
                created_at: "2026-10-01T00:00:00Z",
              })),
              error: null,
            };
          if (tabela === "cron_jobs")
            r = opcoes.falharCronJobs
              ? { data: null, error: { message: "fetch failed" } }
              : { data: lote.includes(ULTIMO) ? [{ contact_id: ULTIMO }] : [], error: null };
          if (tabela === "calendar_appointments")
            r = {
              data:
                lote.includes(ULTIMO) && cursor < "a1"
                  ? [{ id: "a1", contact_id: ULTIMO, revision: 1, status: "confirmed", starts_at: "2099-01-01T12:00:00Z", ends_at: "2099-01-01T13:00:00Z" }]
                  : [],
              error: null,
            };
          return Promise.resolve(r).then(resolve);
        },
      };
      return q;
    },
  };
  return { db, lotes };
}

function cobreTodosEmLotes(lista: string[][] | undefined) {
  expect(lista?.length).toBeGreaterThan(1);
  for (const l of lista!) expect(l.length).toBeLessThanOrEqual(IDS_POR_LOTE);
  expect(new Set(lista!.flat())).toEqual(new Set(contatos));
}

it("agenda com 393 contatos lê em lotes e acha o compromisso do último", async () => {
  const { db, lotes } = duble();
  const p = await protecaoAgendaSupabase(db as never, ORG, contatos, AGORA);
  cobreTodosEmLotes(lotes.calendar_appointments);
  expect(p.size).toBe(393);
  expect(p.get(ULTIMO)).toMatchObject({ adiar: true, appointment_id: "a1" });
  expect(p.get(contatos[0]!)).toMatchObject({ adiar: false, motivo: "sem_compromisso" });
});

it("vigia de risco com 393 contatos: follow-ups e agenda em lotes, nenhum lead perdido", async () => {
  const { db, lotes } = duble();
  const estados = await calculaBucketsAtuais(db as never, ORG, AGORA);
  cobreTodosEmLotes(lotes.cron_jobs);
  cobreTodosEmLotes(lotes.calendar_appointments);
  expect(estados).toHaveLength(393);
  expect(estados.find((e) => e.contactId === contatos[0])?.bucket).toBe("critico");
  expect(estados.find((e) => e.contactId === ULTIMO)?.bucket).not.toBe("critico");
});

it("falha na leitura de follow-ups para a passada em vez de marcar abandono", async () => {
  const { db } = duble({ falharCronJobs: true });
  await expect(calculaBucketsAtuais(db as never, ORG, AGORA)).rejects.toThrow("seed de risco (follow-ups)");
});
