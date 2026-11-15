/**
 * (C01) A troca da devolução AUTOMÁTICA ao agente, numa transação só (`pg`, não
 * PostgREST). Chamada por `retomada.ts` quando a origem é o cron `handoff-devolucao`;
 * o clique manual e a ferramenta do agente seguem o release de sempre.
 *
 * Ordem dos locks, a mesma dos escritores de atendimento do autor (`fn_service_inbound`,
 * `fn_mark_conversation_message`, `fn_reply_begin`, follow-up): primeiro o lock comum do
 * contato (`fn_service_lock`, advisory da transação), depois a linha da conversa.
 *
 * 1. trava a linha (`FOR UPDATE`) só se ela está como o cron a viu (dono, nome, hora
 *    de assumir, última entrada e saída, passagem, silêncio, status). Quem assumiu, transferiu ou
 *    respondeu mudou uma dessas colunas: 0 linhas, rollback, nada muda;
 * 2. com a linha travada, confere caso aberto num comando novo (foto nova em READ
 *    COMMITTED). A única entrada em `CASOS_QUE_SEGURAM` é o INSERT de caso, e todo
 *    INSERT em `agent_cases` trava esta mesma linha (`FOR KEY SHARE`, a chave
 *    estrangeira): o caso de quem chegou antes aparece aqui; quem chega depois espera o
 *    nosso COMMIT e o caso nasce com a conversa já na IA;
 * 3. solta o dono e entrega à IA (as colunas que `fn_conversation_assign` muda no
 *    release, mais as da devolução) e grava o histórico de atribuição (o mesmo insert
 *    da função do banco), no mesmo COMMIT.
 *
 * Ninguém vê estado intermediário e não há compensação. Prova no Postgres de teste:
 * tests/invariants/devolucao-automatica-transacional.test.ts.
 */
import type pg from "pg";

import { CASOS_QUE_SEGURAM } from "./devolucao-automatica";

/** A conversa como o cron a viu ao escolhê-la (o formato do PostgREST). */
export interface EstadoVisto {
  status: string | null;
  assignee_kind: string | null;
  assigned_to_user_id: string | null;
  assigned_to_user_name: string | null;
  assigned_at: string | null;
  bot_silenced_until: string | null;
  last_handoff_at: string | null;
  last_handoff_reason: string | null;
  last_outbound_at: string | null;
  last_inbound_at: string | null;
  human_control?: unknown;
}

/** null = a troca ficou. Sem detalhe = corrida esperada (alguém agiu ou há caso aberto). */
export async function transferirSeNadaMudou(
  pool: pg.Pool,
  organizationId: string,
  conversationId: string,
  contactId: string | null,
  visto: EstadoVisto,
  proximoStatus: string,
): Promise<{ ok: false; erro: "assignment_conflict" | "contato_sempre_humano"; detalhe?: string } | null> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    if (contactId !== null) {
      await client.query("select public.fn_service_lock($1, $2)", [organizationId, contactId]);
    }
    const travada = await client.query(
      `select id from public.conversations
        where id = $1 and organization_id = $2
          and status is not distinct from $3
          and assignee_kind is not distinct from $4
          and assigned_to_user_id is not distinct from $5::uuid
          and assigned_to_user_name is not distinct from $6
          and assigned_at is not distinct from $7::timestamptz
          and bot_silenced_until is not distinct from $8::timestamptz
          and last_handoff_at is not distinct from $9::timestamptz
          and last_handoff_reason is not distinct from $10
          and last_outbound_at is not distinct from $11::timestamptz
          and last_inbound_at is not distinct from $12::timestamptz
          and contact_id is not distinct from $13::uuid
          and (metadata->'c01_human_control') is not distinct from $14::jsonb
        for update`,
      [
        conversationId,
        organizationId,
        visto.status,
        visto.assignee_kind,
        visto.assigned_to_user_id,
        visto.assigned_to_user_name,
        visto.assigned_at,
        visto.bot_silenced_until,
        visto.last_handoff_at,
        visto.last_handoff_reason,
        visto.last_outbound_at,
        visto.last_inbound_at,
        contactId,
        visto.human_control == null ? null : JSON.stringify(visto.human_control),
      ],
    );
    if (travada.rowCount === 0) {
      await client.query("rollback");
      return { ok: false, erro: "assignment_conflict" };
    }
    const caso = await client.query(
      `select 1 from public.agent_cases
        where organization_id = $1 and conversation_id = $2 and status = any($3::text[])
        limit 1`,
      [organizationId, conversationId, CASOS_QUE_SEGURAM],
    );
    if ((caso.rowCount ?? 0) > 0) {
      await client.query("rollback");
      return { ok: false, erro: "assignment_conflict" };
    }
    // Só a vencedora libera o contato. Rollback não pode restaurar force_human
    // por cima de uma devolução concorrente que já ganhou.
    if (contactId !== null) {
      const contato = await client.query(
        `update public.contacts set force_human = false
          where organization_id = $1 and id = $2 and ai_opt_out = false returning id`,
        [organizationId, contactId],
      );
      if (contato.rowCount === 0) {
        await client.query("rollback");
        return { ok: false, erro: "contato_sempre_humano" };
      }
    }
    await client.query(
      `update public.conversations
          set assigned_to_user_id = null, assigned_to_user_name = null, assigned_at = null,
              unread_count_for_assignee = 0, bot_silenced_until = null,
              last_handoff_at = null, last_handoff_reason = null,
              metadata = coalesce(metadata, '{}'::jsonb) - 'c01_human_control',
              assignee_kind = 'ai', status = $3, status_changed_at = now(), updated_at = now()
        where id = $1 and organization_id = $2`,
      [conversationId, organizationId, proximoStatus],
    );
    if (visto.assigned_to_user_id !== null) {
      await client.query(
        `insert into public.conversation_assignment_events
           (organization_id, conversation_id, from_user_id, to_user_id, changed_by, reason)
         values ($1, $2, $3, null, null, 'release')`,
        [organizationId, conversationId, visto.assigned_to_user_id],
      );
    }
    await client.query("commit");
    return null;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    return { ok: false, erro: "assignment_conflict", detalhe: e instanceof Error ? e.message : String(e) };
  } finally {
    client.release();
  }
}
