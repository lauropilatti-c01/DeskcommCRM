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

import { encerrarCasoPreservandoAtendimento } from "@/lib/escalacao/encerramento-sem-retomada";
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
            to_json(last_outbound_at)#>>'{}' as last_outbound_at,
            to_json(last_inbound_at)#>>'{}' as last_inbound_at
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


describe("S7a: snapshot e concorrência da mesma transição", () => {
  it("inbound posterior à seleção impede a troca e preserva todas as travas", async () => {
    const c = await conversaComAtendente();
    const visto = await lerVisto(c.conversation);
    await pool.query("update contacts set force_human = true where id = $1", [c.contact]);
    await pool.query("select fn_mark_conversation_message($1, 'inbound', 'nova pergunta', now())", [c.conversation]);
    expect(await trocar(pool, c, visto)).toMatchObject({ erro: "assignment_conflict" });
    expect(await linha(c.conversation)).toMatchObject({ assigned_to_user_id: GOV_AGENT_A, assignee_kind: "user", silencio: "infinity" });
    expect((await pool.query("select force_human from contacts where id = $1", [c.contact])).rows[0].force_human).toBe(true);
    expect((await pool.query("select count(*)::int n from conversation_assignment_events where conversation_id=$1 and reason='release'", [c.conversation])).rows[0].n).toBe(0);
  });
  it("duas transações com a mesma foto produzem uma única soltura", async () => {
    const c = await conversaComAtendente();
    const visto = await lerVisto(c.conversation);
    const resultados = await Promise.all([trocar(pool, c, visto), trocar(pool, c, visto)]);
    expect(resultados.filter(r => r === null)).toHaveLength(1);
    expect(resultados.filter(r => r?.erro === "assignment_conflict")).toHaveLength(1);
    expect((await pool.query("select count(*)::int n from conversation_assignment_events where conversation_id=$1 and reason='release'", [c.conversation])).rows[0].n).toBe(1);
  });
});


describe("S7a: cancelar disputa os mesmos locks da devolução", () => {
  async function caso(conversation: string) {
    return (await pool.query("insert into agent_cases(organization_id,conversation_id,title,summary,blocker) values($1,$2,'Teste','Resumo','Bloqueio') returning id", [GOV_ORG, conversation])).rows[0].id as string;
  }
  it("cancelamento ganha primeiro: devolução espera e aborta pela marca nova", async () => {
    const c = await conversaComAtendente();
    const caseId = await caso(c.conversation), visto = await lerVisto(c.conversation);
    const b = await pool.connect();
    let troca: ReturnType<typeof acompanhar> | undefined;
    try {
      await b.query("begin");
      expect(await encerrarCasoPreservandoAtendimento(b, GOV_ORG, caseId, GOV_AGENT_A, "Já resolvido", c.conversation, c.contact)).toBe(true);
      troca = acompanhar(trocar(pool, c, visto));
      await esperarTravarOuTerminar("fn_service_lock", troca);
      expect(troca.terminou).toBe(false);
      await b.query("commit");
      expect(await troca.p).toMatchObject({ erro: "assignment_conflict" });
      expect((await linha(c.conversation)).assigned_to_user_id).toBe(GOV_AGENT_A);
    } finally { await devolver(b); if (troca) await troca.p; }
  });
  it("devolução chega primeiro, mas o caso aberto a impede; cancelamento continua humano", async () => {
    const c = await conversaComAtendente();
    const caseId = await caso(c.conversation), visto = await lerVisto(c.conversation);
    const pausa = poolQuePara("from public.agent_cases");
    const troca = acompanhar(trocar(pausa.p, c, visto));
    await pausa.parada;
    const b = await pool.connect();
    const fechamento = acompanhar((async () => {
      await b.query("begin");
      const ok = await encerrarCasoPreservandoAtendimento(b, GOV_ORG, caseId, GOV_AGENT_A, "Já resolvido", c.conversation, c.contact);
      await b.query("commit");
      return ok;
    })());
    try {
      await esperarTravarOuTerminar("fn_service_lock", fechamento);
      expect(fechamento.terminou).toBe(false);
      pausa.soltar();
      expect(await troca.p).toMatchObject({ erro: "assignment_conflict" });
      expect(await fechamento.p).toBe(true);
      expect((await linha(c.conversation)).assigned_to_user_id).toBe(GOV_AGENT_A);
    } finally { pausa.soltar(); await troca.p; await fechamento.p; await devolver(b); }
  });
  it("falha depois da marca desfaz cancelamento, nota, sino e metadados no rollback", async () => {
    const c = await conversaComAtendente();
    const caseId = await caso(c.conversation);
    const aviso = (await pool.query("insert into agent_inbox_items(organization_id,kind,severity,title,body,ref_kind,ref_id,status) values($1,'other','warn','Teste','Corpo','agent_case',$2,'open') returning id", [GOV_ORG, caseId])).rows[0].id;
    const b = await pool.connect();
    try {
      await b.query("begin");
      const db = { query: async (sql: string, args?: unknown[]) => {
        const r = await b.query(sql, args);
        if (sql.includes("set metadata =")) throw new Error("falha injetada depois da marca");
        return r;
      }};
      await expect(encerrarCasoPreservandoAtendimento(db, GOV_ORG, caseId, GOV_AGENT_A, "Nota", c.conversation, c.contact)).rejects.toThrow("falha injetada");
      await b.query("rollback");
      expect((await pool.query("select status from agent_cases where id=$1", [caseId])).rows[0].status).toBe("awaiting_human");
      expect((await pool.query("select count(*)::int n from agent_case_events where case_id=$1 and kind='cancelled'", [caseId])).rows[0].n).toBe(0);
      expect((await pool.query("select status from agent_inbox_items where id=$1", [aviso])).rows[0].status).toBe("open");
      expect((await pool.query("select metadata from conversations where id=$1", [c.conversation])).rows[0].metadata?.c01_human_control).toBeUndefined();
    } finally { await devolver(b); }
  });
});


it("S7a: opt-out ligado depois da seleção impede liberar contato e conversa", async () => {
  const c = await conversaComAtendente();
  const visto = await lerVisto(c.conversation);
  await pool.query("update contacts set force_human=true, ai_opt_out=true where id=$1", [c.contact]);
  expect(await trocar(pool, c, visto)).toMatchObject({ erro: "contato_sempre_humano" });
  expect((await linha(c.conversation)).assigned_to_user_id).toBe(GOV_AGENT_A);
  expect((await pool.query("select force_human from contacts where id=$1", [c.contact])).rows[0].force_human).toBe(true);
});
