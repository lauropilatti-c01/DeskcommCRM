/**
 * (C01, -c01.39) ETIQUETA "NÃO CHAMAR" CONTRA O BANCO DE VERDADE.
 *
 * O SQL do critério (`sqlNaoContatar`) roda nas colunas reais de `contacts.tags` e
 * `crm_leads.tags`, e a mensagem com hora marcada (que sai como envio de pessoa, sem
 * `proactiveContext`, então a porta comum não a pega) é recusada ao agendar e não sai no
 * horário quando a etiqueta entra depois. Tirar a etiqueta libera o próximo agendamento.
 *
 * SABOTAGEM: tirar `${sqlNaoContatar("c")} as nao_contatar` de `lerConversa` ou de
 * `lerRetratoNoEnvio` em `lib/followup/c01-mensagem-agendada.ts` = os casos "recusa ao
 * agendar" e "não sai no horário" caem; o controle segue verde.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { sqlNaoContatar } from "@/lib/contacts/nao-contatar";
import { agendarMensagemC01, executarAgendadaC01 } from "@/lib/followup/c01-mensagem-agendada";

import { GOV_AGENT_A, GOV_ORG, GOV_PIPELINE, GOV_SESSION, GOV_STAGE, seedGov, sql } from "./gov-helpers";

const NO_CONTATO = "eeeeeeee-3333-4000-8000-000000000001";
const NO_NEGOCIO = "eeeeeeee-3333-4000-8000-000000000002";
const LIVRE = "eeeeeeee-3333-4000-8000-000000000003";
const CONV: Record<string, string> = {
  [NO_CONTATO]: "eeeeeeee-4444-4000-8000-000000000001",
  [NO_NEGOCIO]: "eeeeeeee-4444-4000-8000-000000000002",
  [LIVRE]: "eeeeeeee-4444-4000-8000-000000000003",
};
const NEGOCIO_MARCADO = "eeeeeeee-6666-4000-8000-000000000002";
const NEGOCIO_LIVRE = "eeeeeeee-6666-4000-8000-000000000003";

const PORTA = process.env.TEST_DB_PORT ?? "54329";
const pool = new pg.Pool({ connectionString: `postgres://postgres:postgres@127.0.0.1:${PORTA}/postgres`, max: 3 });

const agendar = (contato: string, chave: string) =>
  agendarMensagemC01(pool, {
    organizationId: GOV_ORG,
    conversationId: CONV[contato]!,
    autor: { id: GOV_AGENT_A, nome: "Vendedora" },
    texto: "Oi, passando para confirmar.",
    para: new Date(Date.now() + 10 * 60_000),
    chave,
    agora: new Date(),
  });

beforeAll(async () => {
  seedGov();
  sql(`
    insert into public.contacts (id, organization_id, display_name, tags) values
      ('${NO_CONTATO}', '${GOV_ORG}', 'Etiqueta no contato', '{aluno,nao-contatar}'),
      ('${NO_NEGOCIO}', '${GOV_ORG}', 'Etiqueta no negocio', '{}'),
      ('${LIVRE}', '${GOV_ORG}', 'Sem etiqueta', '{aluno}')
      on conflict (id) do update set tags = excluded.tags;
    ${Object.entries(CONV).map(([contato, conversa]) => `
    insert into public.conversations (id, organization_id, contact_id, channel_session_id, status, last_inbound_at)
      values ('${conversa}', '${GOV_ORG}', '${contato}', '${GOV_SESSION}', 'open', now() - interval '10 minutes')
      on conflict (id) do update set status = 'open', last_inbound_at = excluded.last_inbound_at;`).join("")}
    insert into public.crm_leads (id, organization_id, pipeline_id, stage_id, contact_id, title, tags) values
      ('${NEGOCIO_MARCADO}', '${GOV_ORG}', '${GOV_PIPELINE}', '${GOV_STAGE}', '${NO_NEGOCIO}', 'Negocio marcado', '{formulario-respondido,nao-contatar}'),
      ('${NEGOCIO_LIVRE}', '${GOV_ORG}', '${GOV_PIPELINE}', '${GOV_STAGE}', '${LIVRE}', 'Negocio livre', '{formulario-respondido}')
      on conflict (id) do update set tags = excluded.tags;
    delete from public.cron_jobs where organization_id = '${GOV_ORG}' and contact_id in ('${NO_CONTATO}', '${NO_NEGOCIO}', '${LIVRE}');
  `);
});

afterAll(async () => {
  await pool.end();
});

describe("etiqueta não chamar no banco", () => {
  it("o critério SQL vê a etiqueta no contato e em qualquer negócio dele", async () => {
    const { rows } = await pool.query<{ id: string; nc: boolean }>(
      `select c.id::text as id, ${sqlNaoContatar("c")} as nc from public.contacts c where c.id = any($1::uuid[])`,
      [[NO_CONTATO, NO_NEGOCIO, LIVRE]],
    );
    const porId = Object.fromEntries(rows.map((r) => [r.id, r.nc]));
    expect(porId).toEqual({ [NO_CONTATO]: true, [NO_NEGOCIO]: true, [LIVRE]: false });
  });

  it("hora marcada: recusa ao agendar (contato ou negócio); o controle agenda", async () => {
    expect(await agendar(NO_CONTATO, "11111111-1111-4111-8111-111111111111")).toEqual({ ok: false, codigo: "nao_contatar" });
    expect(await agendar(NO_NEGOCIO, "22222222-2222-4222-8222-222222222222")).toEqual({ ok: false, codigo: "nao_contatar" });
    expect(await agendar(LIVRE, "33333333-3333-4333-8333-333333333333")).toMatchObject({ ok: true });
  });

  it("a etiqueta entra depois de agendar: no horário não sai e o motivo fica na linha; tirar libera o próximo", async () => {
    const { rows } = await pool.query<{ id: string; payload: Record<string, unknown> }>(
      `select id::text, payload from public.cron_jobs where organization_id = $1 and contact_id = $2 and enabled`,
      [GOV_ORG, LIVRE],
    );
    expect(rows).toHaveLength(1);
    sql(`update public.crm_leads set tags = '{formulario-respondido,nao-contatar}' where id = '${NEGOCIO_LIVRE}';`);
    const enviar = vi.fn(async () => ({ status: "sent", sent_at: new Date().toISOString() }));
    const desfecho = await executarAgendadaC01(
      pool,
      { organization_id: GOV_ORG, contact_id: LIVRE, payload: rows[0]!.payload },
      { agora: () => new Date(Date.now() + 11 * 60_000), enviar },
    );
    expect(desfecho).toBe("nao_enviado");
    expect(enviar).not.toHaveBeenCalled();
    const linha = await pool.query<{ last_error: string }>(`select last_error from public.cron_jobs where id = $1`, [rows[0]!.id]);
    expect(linha.rows[0]!.last_error).toBe("nao_enviado:nao_contatar");

    sql(`update public.crm_leads set tags = '{formulario-respondido}' where id = '${NEGOCIO_LIVRE}';`);
    expect(await agendar(LIVRE, "44444444-4444-4444-8444-444444444444")).toMatchObject({ ok: true });
  });
});
