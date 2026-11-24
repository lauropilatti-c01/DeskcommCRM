/**
 * (C01, c01.38) A mensagem com hora marcada da vendedora (`source = 'c01_agendada'`) não pode ser
 * reagendada pelo caminho do retorno (`schedule_followup` da Marina, ferramenta `retencao`): a linha
 * manteria o texto literal dela e o desvio do turno o mandaria no horário escolhido por outro.
 */
import { describe, expect, it, vi } from "vitest";

import { criaRetornoDbPg } from "@/lib/followup/retorno-pg";
import { criaRetornoDbSupabase } from "@/lib/followup/retorno-crm";

const anterior = { id: "job-1", contactId: "contato-1", quando: "2026-11-24T20:10:00.000Z", prometidoPara: null } as never;
const novo = { quando: new Date("2026-11-25T13:00:00Z"), payload: { reason: "retorno" } } as never;

describe("mensagem agendada pela vendedora não se reagenda pelo retorno", () => {
  it("Postgres: o update exclui a origem c01_agendada", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const db = criaRetornoDbPg({ query } as never);
    expect(await db.reagenda!("org-1", anterior, novo)).toBeNull();
    const sql = String(query.mock.calls.at(-1)?.[0]);
    expect(sql).toContain("update cron_jobs");
    expect(sql).toContain("coalesce(payload->>'source', '') <> 'c01_agendada'");
  });

  it("Supabase: com a linha viva sendo agendada, não grava nada", async () => {
    const update = vi.fn();
    const linha = { id: "job-1", contact_id: "contato-1", next_run_at: "2026-11-24T20:10:00.000Z", enabled: true, payload: { source: "c01_agendada", promised_at: null } };
    const consulta: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "filter"]) consulta[m] = () => consulta;
    consulta.maybeSingle = async () => ({ data: linha, error: null });
    const admin = { from: () => ({ ...consulta, update }) };
    const db = criaRetornoDbSupabase(admin as never);
    expect(await db.reagenda!("org-1", anterior, novo)).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
});
