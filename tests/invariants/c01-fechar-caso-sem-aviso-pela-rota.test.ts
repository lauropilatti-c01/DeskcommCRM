/**
 * (C01, mapa de casos de 03/11, item 16) A ROTA `POST .../close` contra Postgres de verdade.
 *
 * O teste do autor (`caso-encerrado-sem-aviso.test.ts`, invariante) chama a função de
 * baixo; o unitário chama a rota com banco de mentira. Este junta os dois: a rota real
 * sobre o banco efêmero, para provar no banco a nota obrigatória, a recusa do viewer e
 * que fechar não gera mensagem nem job.
 *
 * O que é dublado: a sessão (`requireRole` lê o papel da pessoa em `user_organizations`
 * deste banco e aplica o mesmo `ROLE_RANK`), a guarda de impersonação e a auditoria
 * (que escreve por outro cliente). O pool da rota é o banco efêmero.
 */
import pg from "pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { avaliarDevolucao } from "@/lib/escalacao/devolucao-automatica";
import { transferirSeNadaMudou } from "@/lib/escalacao/troca-automatica";
import { fail } from "@/lib/api/wrappers";
import { ROLE_RANK, type AuthUser, type Role } from "@/lib/auth/types";

import { GOV_AGENT_A, GOV_ORG, GOV_SESSION, GOV_VIEWER, seedGov, sql } from "./gov-helpers";

const PORTA = process.env.TEST_DB_PORT ?? "54329";
const pool = new pg.Pool({ connectionString: `postgres://postgres:postgres@127.0.0.1:${PORTA}/postgres`, max: 2 });

const sessao = vi.hoisted(() => ({ userId: "", antesDaTransacao: null as null | (() => Promise<void>) }));

// `antesDaTransacao` roda entre a leitura do estado (fora da transação) e o `begin`: a corrida.
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => ({
    query: (...args: Parameters<typeof pool.query>) => pool.query(...args),
    connect: async () => {
      const gancho = sessao.antesDaTransacao;
      sessao.antesDaTransacao = null;
      if (gancho) await gancho();
      return pool.connect();
    },
  }),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => ({})) }));
vi.mock("@/lib/escalacao/chamados", () => ({ conversasVisiveisDosCasos: vi.fn(async () => [CONVERSA]) }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async (min: Role) => {
    const { rows } = await pool.query<{ role: Role }>(
      `select role from public.user_organizations where user_id = $1 and organization_id = $2`,
      [sessao.userId, GOV_ORG],
    );
    const role = rows[0]?.role;
    if (!role || ROLE_RANK[role] < ROLE_RANK[min]) {
      return { ok: false, response: fail("forbidden_role", `Requer role >= ${min}.`, 403, {}) };
    }
    const user = { id: sessao.userId, idioma: "pt-BR" } as AuthUser;
    return { ok: true, user, org: { orgId: GOV_ORG, name: "Org", role } };
  }),
}));

const CONTATO = "cccccccc-3333-4000-8000-0000000000c1";
const CONVERSA = "cccccccc-4444-4000-8000-0000000000c1";

beforeAll(() => {
  seedGov();
  sql(`
    insert into public.contacts (id, organization_id, display_name)
      values ('${CONTATO}', '${GOV_ORG}', 'C01 Fechar Sem Aviso') on conflict do nothing;
    insert into public.conversations (id, organization_id, contact_id, channel_session_id, status)
      values ('${CONVERSA}', '${GOV_ORG}', '${CONTATO}', '${GOV_SESSION}', 'ai_handling') on conflict do nothing;
  `);
});

afterAll(async () => {
  await pool.end();
});

async function casoAberto(): Promise<string> {
  await pool.query(`delete from agent_cases where organization_id = $1 and conversation_id = $2`, [GOV_ORG, CONVERSA]);
  const { rows } = await pool.query<{ id: string }>(
    `insert into agent_cases (organization_id, conversation_id, title, summary, blocker)
       values ($1, $2, 'Caso de teste', 'resumo', 'bloqueio') returning id`,
    [GOV_ORG, CONVERSA],
  );
  return rows[0]!.id;
}

async function fechar(caseId: string, userId: string, corpo: Record<string, unknown>): Promise<number> {
  sessao.userId = userId;
  const { POST } = await import("@/app/api/v1/ai/cases/[id]/close/route");
  const req = new NextRequest(`http://localhost/api/v1/ai/cases/${caseId}/close`, {
    method: "POST",
    body: JSON.stringify(corpo),
  });
  const res = await POST(req, { params: Promise.resolve({ id: caseId }) });
  return res.status;
}

async function estado(caseId: string) {
  const caso = await pool.query<{ status: string }>(`select status from agent_cases where id = $1`, [caseId]);
  const eventos = await pool.query<{ kind: string; actor_kind: string; actor_user_id: string | null; body: string | null }>(
    `select kind, actor_kind, actor_user_id, body from agent_case_events where case_id = $1 and kind <> 'opened'`,
    [caseId],
  );
  const mensagens = await pool.query<{ n: number }>(
    `select count(*)::int as n from messages where conversation_id = $1`,
    [CONVERSA],
  );
  const jobs = await pool.query<{ n: number }>(
    `select count(*)::int as n from job_queue
      where organization_id = $1 and (contact_id = $2 or payload->>'conversation_id' = $3 or payload->>'case_id' = $4)`,
    [GOV_ORG, CONTATO, CONVERSA, caseId],
  );
  return { status: caso.rows[0]?.status, eventos: eventos.rows, mensagens: mensagens.rows[0]!.n, jobs: jobs.rows[0]!.n };
}

describe("(C01) POST /api/v1/ai/cases/:id/close no banco real", () => {
  it("sem nota: 400 e o caso continua aberto, sem evento", async () => {
    const caseId = await casoAberto();
    expect(await fechar(caseId, GOV_AGENT_A, {})).toBe(400);
    expect(await fechar(caseId, GOV_AGENT_A, { note: "   " })).toBe(400);
    const e = await estado(caseId);
    expect(e.status).toBe("awaiting_human");
    expect(e.eventos).toEqual([]);
  });

  it("viewer: 403 e o caso continua aberto, sem evento", async () => {
    const caseId = await casoAberto();
    expect(await fechar(caseId, GOV_VIEWER, { note: "encerrar" })).toBe(403);
    const e = await estado(caseId);
    expect(e.status).toBe("awaiting_human");
    expect(e.eventos).toEqual([]);
  });

  it("atendente com nota: cancelled, nota assinada, zero mensagens e zero jobs; de novo, 409 sem mudar nada", async () => {
    const caseId = await casoAberto();
    const antes = await estado(caseId);

    expect(await fechar(caseId, GOV_AGENT_A, { note: "resolvido fora do atendimento" })).toBe(200);
    const depois = await estado(caseId);
    expect(depois.status).toBe("cancelled");
    expect(depois.eventos).toEqual([
      { kind: "cancelled", actor_kind: "human", actor_user_id: GOV_AGENT_A, body: "resolvido fora do atendimento" },
    ]);
    expect(depois.mensagens).toBe(antes.mensagens);
    expect(depois.jobs).toBe(0);

    expect(await fechar(caseId, GOV_AGENT_A, { note: "outra vez" })).toBe(409);
    expect(await estado(caseId)).toEqual(depois);
  });

  it("corrida: outro atendente pede informação ao cliente no meio → 409; o caso segue aguardando o cliente e o sino fica aberto", async () => {
    const caseId = await casoAberto();
    const AVISO = "cccccccc-8888-4000-8000-0000000000c1";
    await pool.query(
      `insert into agent_inbox_items (id, organization_id, kind, severity, title, body, ref_kind, ref_id, status)
         values ($1, $2, 'other', 'warn', 'A IA pediu ajuda à equipe', 'corpo', 'agent_case', $3, 'open')
       on conflict (id) do update set status = 'open', resolved_at = null, ref_id = excluded.ref_id`,
      [AVISO, GOV_ORG, caseId],
    );
    sessao.antesDaTransacao = async () => {
      await pool.query(`update agent_cases set status = 'awaiting_lead' where id = $1`, [caseId]);
    };

    expect(await fechar(caseId, GOV_AGENT_A, { note: "encerrar" })).toBe(409);
    const e = await estado(caseId);
    expect(e.status).toBe("awaiting_lead");
    expect(e.eventos).toEqual([]);
    expect(e.jobs).toBe(0);
    const { rows } = await pool.query<{ status: string }>(`select status from agent_inbox_items where id = $1`, [AVISO]);
    expect(rows[0]?.status).toBe("open");
  });
});


describe("S7a: cancelamento preserva o humano pelo prazo atual", () => {
  it("cancela sem despacho; snapshot antigo perde; prazo vence e só uma troca acontece", async () => {
    const caseId = await casoAberto();
    await pool.query("select fn_conversation_assign($1,$2,$3,'claim',null,false)", [GOV_ORG, CONVERSA, GOV_AGENT_A]);
    await pool.query("update conversations set assigned_at=now()-interval '2 hours', last_outbound_at=now()-interval '1 hour' where id=$1", [CONVERSA]);
    const foto = async () => (await pool.query("select to_json(c) as c from conversations c where id=$1", [CONVERSA])).rows[0].c;
    const antes = await foto();
    expect(await fechar(caseId, GOV_AGENT_A, { note: "já tratei com o cliente" })).toBe(200);
    const depois = await foto();
    expect(depois.assigned_to_user_id).toBe(antes.assigned_to_user_id);
    expect(depois.assigned_at).toBe(antes.assigned_at);
    expect(depois.last_outbound_at).toBe(antes.last_outbound_at);
    expect(depois.metadata.c01_human_control).toMatchObject({ case_id: caseId, assigned_to_user_id: GOV_AGENT_A, assigned_at: antes.assigned_at });
    expect((await estado(caseId)).jobs).toBe(0);
    expect((await pool.query("select count(*)::int n from event_log where entity_id=$1 and event_type='ai.handoff_resolved'", [CONVERSA])).rows[0].n).toBe(0);
    const sel = { prazoPorOrg: new Map([[GOV_ORG, 10]]), sessoesComAgente: new Map([[GOV_ORG, new Set([GOV_SESSION])]]), conversasComCasoAberto: new Set<string>(), agoraMs: Date.now() };
    expect(avaliarDevolucao(depois, sel)).toEqual({ devolver: false, motivo: "dentro_do_prazo" });
    expect(await transferirSeNadaMudou(pool, GOV_ORG, CONVERSA, CONTATO, antes, "ai_handling"))
      .toMatchObject({ erro: "assignment_conflict" });
    // Passa o relógio lógico; a marca e o snapshot continuam os mesmos.
    expect(avaliarDevolucao(depois, { ...sel, agoraMs: Date.now()+11*60_000 })).toEqual({ devolver: true, minutos: 10 });
    const visto = { ...depois, human_control: depois.metadata.c01_human_control };
    const resultados = await Promise.all([1, 2].map(() => transferirSeNadaMudou(pool, GOV_ORG, CONVERSA, CONTATO, visto, "ai_handling")));
    expect(resultados.filter(r => r === null)).toHaveLength(1);
    expect((await foto()).metadata.c01_human_control).toBeUndefined();
  });
});
