/**
 * (C01) A TROCA DA DEVOLUÇÃO AUTOMÁTICA É ATÔMICA E COORDENADA — no Postgres de verdade.
 *
 * `transferirSeNadaMudou` (lib/escalacao/troca-automatica.ts) devolve ao agente a conversa
 * que o cron achou vencida. O dublê do teste de unidade só mostra a ordem dos comandos;
 * aqui as corridas acontecem com conexões concorrentes sobre o baseline real:
 *
 * - a atendente assume (fn_conversation_assign) ou responde (fn_mark_conversation_message)
 *   segurando a linha: a troca espera e, depois, não acontece;
 * - um caso é aberto segurando a linha (a chave estrangeira trava a conversa): a troca
 *   espera, vê o caso e não acontece;
 * - a troca chega primeiro e para antes do COMMIT: quem lê a conversa ainda vê a
 *   atendente (nada intermediário), quem abre caso espera e o caso nasce depois da troca;
 * - um caso movido para a conversa por UPDATE da chave (a junção de contatos do baseline)
 *   segura do mesmo jeito que o INSERT;
 * - caso esperando o lead também segura; sem ninguém agir, a troca acontece com o
 *   histórico de atribuição.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { transferirSeNadaMudou, type EstadoVisto } from "@/lib/escalacao/troca-automatica";

import { GOV_AGENT_A, GOV_AGENT_B, GOV_ORG, GOV_SESSION, seedGov } from "./gov-helpers";

const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT ?? 54329}/postgres`,
  max: 10,
});

beforeAll(() => seedGov());
afterAll(async () => pool.end());

async function conversaComAtendente() {
  const contact = randomUUID();
  const conversation = randomUUID();
  await pool.query("insert into contacts(id,organization_id,display_name) values($1,$2,'Troca')", [
    contact,
    GOV_ORG,
  ]);
  await pool.query(
    "insert into conversations(id,organization_id,contact_id,channel_session_id,status) values($1,$2,$3,$4,'open')",
    [conversation, GOV_ORG, contact, GOV_SESSION],
  );
  const claim = await pool.query("select id from fn_conversation_assign($1,$2,$3,'claim',null,true)", [
    GOV_ORG,
    conversation,
    GOV_AGENT_A,
  ]);
  expect(claim.rows).toHaveLength(1);
  await pool.query(
    `update conversations
        set assigned_at = now() - interval '3 hours', last_outbound_at = now() - interval '2 hours'
      where id = $1`,
    [conversation],
  );
  return { contact, conversation };
}

/** O estado como o cron o recebe do PostgREST (que serializa com to_json). */
async function lerVisto(conversation: string): Promise<EstadoVisto> {
  const { rows } = await pool.query(
    `select status, assignee_kind, assigned_to_user_id, assigned_to_user_name,
            to_json(assigned_at)#>>'{}' as assigned_at,
            to_json(bot_silenced_until)#>>'{}' as bot_silenced_until,
            to_json(last_handoff_at)#>>'{}' as last_handoff_at,
            last_handoff_reason,
            to_json(last_outbound_at)#>>'{}' as last_outbound_at
       from conversations where id = $1`,
    [conversation],
  );
  return rows[0] as EstadoVisto;
}

async function linha(conversation: string) {
  const { rows } = await pool.query(
    "select assigned_to_user_id, assignee_kind, bot_silenced_until::text as silencio, status from conversations where id = $1",
    [conversation],
  );
  return rows[0] as { assigned_to_user_id: string | null; assignee_kind: string | null; silencio: string | null; status: string };
}

const trocar = (p: pg.Pool, c: { contact: string; conversation: string }, visto: EstadoVisto) =>
  transferirSeNadaMudou(p, GOV_ORG, c.conversation, c.contact, visto, "ai_handling");

/** A promessa e se ela já terminou (sem esperar por ela). */
function acompanhar<T>(p: Promise<T>) {
  const a = { p, terminou: false };
  void p.finally(() => (a.terminou = true)).catch(() => undefined);
  return a;
}

/**
 * Espera até um comando com este trecho estar parado num lock OU a operação terminar
 * (com a trava errada ela não espera: termina, e quem decide é a asserção seguinte).
 */
async function esperarTravarOuTerminar(trecho: string, op: { terminou: boolean }) {
  for (let i = 0; i < 200; i++) {
    if (op.terminou) return;
    const { rows } = await pool.query(
      "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query ilike $1",
      [`%${trecho}%`],
    );
    if (rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`nem travou nem terminou: ${trecho}`);
}

/** O trecho da leitura que trava a linha, igual com qualquer força de trava. */
const LEITURA_DA_TROCA = "assigned_to_user_name is not distinct from";

/** Devolve a conexão sem transação aberta (um teste que falha não contamina o seguinte). */
async function devolver(b: pg.PoolClient) {
  await b.query("rollback").catch(() => undefined);
  b.release();
}

/** O mesmo pool, mas a transação da troca para depois do comando que contém `trecho`. */
function poolQuePara(trecho: string) {
  let soltar!: () => void;
  const solta = new Promise<void>((r) => (soltar = r));
  let parou!: () => void;
  const parada = new Promise<void>((r) => (parou = r));
  const p = {
    connect: async () => {
      const c = await pool.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          const r = await c.query(sql, params);
          if (sql.includes(trecho)) {
            parou();
            await solta;
          }
          return r;
        },
        release: () => c.release(),
      };
    },
  } as unknown as pg.Pool;
  return { p, parada, soltar };
}

async function abrirCaso(client: pg.Pool | pg.PoolClient, conversation: string, status = "awaiting_human") {
  await client.query(
    `insert into agent_cases (organization_id, conversation_id, title, summary, blocker, status)
     values ($1, $2, 'Caso da corrida', 'resumo', 'bloqueio', $3)`,
    [GOV_ORG, conversation, status],
  );
}

describe("C01: troca da devolução automática no banco", () => {
  it("sem ninguém agir, troca: IA, sem silêncio, e o histórico de soltura", async () => {
    const c = await conversaComAtendente();
    const visto = await lerVisto(c.conversation);
    expect(visto.bot_silenced_until).toBe("infinity");

    expect(await trocar(pool, c, visto)).toBeNull();
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: null, assignee_kind: "ai", silencio: null });
    const { rows } = await pool.query(
      "select from_user_id, to_user_id, reason from conversation_assignment_events where conversation_id = $1 order by created_at desc limit 1",
      [c.conversation],
    );
    expect(rows[0]).toEqual({ from_user_id: GOV_AGENT_A, to_user_id: null, reason: "release" });
  });

  it("a atendente transfere segurando a linha: a troca espera e não acontece", async () => {
    const c = await conversaComAtendente();
    const visto = await lerVisto(c.conversation);
    const b = await pool.connect();
    try {
      await b.query("begin");
      const t = await b.query("select id from fn_conversation_assign($1,$2,$3,'transfer',$4,true)", [
        GOV_ORG,
        c.conversation,
        GOV_AGENT_B,
        GOV_AGENT_A,
      ]);
      expect(t.rows).toHaveLength(1);
      const troca = acompanhar(trocar(pool, c, visto));
      await esperarTravarOuTerminar(LEITURA_DA_TROCA, troca);
      await b.query("commit");
      expect(await troca.p).toEqual({ ok: false, erro: "assignment_conflict" });
    } finally {
      await devolver(b);
    }
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: GOV_AGENT_B, assignee_kind: "user", silencio: "infinity" });
  });

  it("a atendente responde segurando a linha: a troca espera e não acontece", async () => {
    const c = await conversaComAtendente();
    const visto = await lerVisto(c.conversation);
    const b = await pool.connect();
    try {
      await b.query("begin");
      await b.query("select public.fn_mark_conversation_message($1,'outbound','já vejo isso',now())", [c.conversation]);
      const troca = acompanhar(trocar(pool, c, visto));
      await esperarTravarOuTerminar("fn_service_lock", troca);
      await b.query("commit");
      expect(await troca.p).toEqual({ ok: false, erro: "assignment_conflict" });
    } finally {
      await devolver(b);
    }
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: GOV_AGENT_A, silencio: "infinity" });
  });

  it("caso aberto segurando a linha (chave estrangeira): a troca espera, vê o caso e não acontece", async () => {
    const c = await conversaComAtendente();
    const visto = await lerVisto(c.conversation);
    const b = await pool.connect();
    try {
      await b.query("begin");
      await abrirCaso(b, c.conversation);
      const troca = acompanhar(trocar(pool, c, visto));
      await esperarTravarOuTerminar(LEITURA_DA_TROCA, troca);
      await b.query("commit");
      expect(await troca.p).toEqual({ ok: false, erro: "assignment_conflict" });
    } finally {
      await devolver(b);
    }
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: GOV_AGENT_A, silencio: "infinity" });
  });

  it("a troca chega primeiro: quem lê vê a atendente até o COMMIT; quem abre caso espera, e o caso nasce depois", async () => {
    const c = await conversaComAtendente();
    const visto = await lerVisto(c.conversation);
    const { p, parada, soltar } = poolQuePara("update public.conversations");
    const troca = trocar(p, c, visto);
    try {
      await parada;

      // Consumidor concorrente: nada intermediário à vista.
      expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: GOV_AGENT_A, assignee_kind: "user", silencio: "infinity" });

      // Quem abre caso agora fica preso até o COMMIT da troca (a chave estrangeira pede a
      // mesma linha). Com trava mais fraca, o caso entraria aqui, com a troca ainda aberta.
      const caso = acompanhar(abrirCaso(pool, c.conversation));
      await esperarTravarOuTerminar("insert into agent_cases", caso);
      expect(caso.terminou).toBe(false);

      soltar();
      expect(await troca).toBeNull();
      await caso.p;
    } finally {
      soltar();
    }
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: null, assignee_kind: "ai" });
    const { rows } = await pool.query("select count(*)::int as n from agent_cases where conversation_id = $1", [c.conversation]);
    expect(rows[0].n).toBe(1);
  });

  it("caso movido para a conversa (junção de contatos, baseline) segurando a linha: a troca espera e não acontece", async () => {
    const c = await conversaComAtendente();
    const outra = await conversaComAtendente();
    await abrirCaso(pool, outra.conversation);
    const visto = await lerVisto(c.conversation);
    const b = await pool.connect();
    try {
      await b.query("begin");
      // O mesmo UPDATE do baseline: muda a chave estrangeira, e o Postgres trava a linha nova.
      await b.query("update agent_cases set conversation_id = $1 where conversation_id = $2", [c.conversation, outra.conversation]);
      const troca = acompanhar(trocar(pool, c, visto));
      await esperarTravarOuTerminar(LEITURA_DA_TROCA, troca);
      await b.query("commit");
      expect(await troca.p).toEqual({ ok: false, erro: "assignment_conflict" });
    } finally {
      await devolver(b);
    }
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: GOV_AGENT_A, silencio: "infinity" });
  });

  it("caso esperando o lead também segura", async () => {
    const c = await conversaComAtendente();
    await abrirCaso(pool, c.conversation, "awaiting_lead");
    expect(await trocar(pool, c, await lerVisto(c.conversation))).toEqual({ ok: false, erro: "assignment_conflict" });
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: GOV_AGENT_A });
  });
});
