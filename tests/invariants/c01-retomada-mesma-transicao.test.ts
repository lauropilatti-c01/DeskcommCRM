/** S7a: retorno real + CAS pg + eventos persistidos. Sem IA, envio ou dreno.
 * Não prova dedup de eventos independentes para a mesma inbound (S7b).
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { devolverAtendimentoAoAgente } from "@/lib/escalacao/retomada";
import type { EstadoVisto } from "@/lib/escalacao/troca-automatica";
import { GOV_AGENT_A, GOV_ORG, GOV_SESSION, seedGov } from "./gov-helpers";

vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/ai/elegibilidade/autorizacao", () => ({ autorizarContatoParaIA: vi.fn(async () => undefined) }));
vi.mock("@/lib/escalacao/continuidade", () => ({ lerContinuidadeHumana: vi.fn(async () => ({ houveAtendimentoHumano: false, decisoes: [], notas: [] })) }));

const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT ?? 54329}/postgres`, max: 8 });
beforeAll(() => seedGov());
afterAll(() => pool.end());

/** Só o transporte PostgREST é adaptado. Leituras, writes e emit_event usam o banco real. */
function cliente() {
  const writes: string[] = [];
  const from = (table: string) => {
    if (!["conversations", "contacts", "messages", "event_log", "crm_leads", "crm_pipelines"].includes(table)) throw new Error(`Tabela inesperada: ${table}`);
    const filtros: string[] = [], args: unknown[] = [], ordenacao: string[] = [];
    let limite = "", patch: Record<string, unknown> | undefined;
    const coluna = (s: string) => {
      if (!/^[a-z_]+(?:->>[a-z_]+)?$/.test(s)) throw new Error(`Coluna inesperada: ${s}`);
      return s.includes("->>") ? s.replace(/->>([a-z_]+)/, "->>'$1'") : s;
    };
    const filtrar = (key: string, op: string, value: unknown) => {
      args.push(value);
      filtros.push(`${coluna(key)} ${op} $${args.length}`);
      return q;
    };
    const executar = async (unica: boolean) => {
      const where = filtros.length ? ` where ${filtros.join(" and ")}` : "";
      let sql = `select * from ${table}${where}${ordenacao.length ? ` order by ${ordenacao.join(",")}` : ""}${limite}`;
      const valores = [...args];
      if (patch) {
        writes.push(table);
        const sets = Object.entries(patch).map(([key, value]) => { valores.push(value); return `${coluna(key)}=$${valores.length}`; });
        sql = `update ${table} set ${sets.join(",")}${where} returning *`;
      }
      const { rows } = await pool.query(sql, valores);
      const data = JSON.parse(JSON.stringify(rows));
      return { data: unica ? data[0] ?? null : data, error: null };
    };
    const q = {
      select: () => q,
      eq: (key: string, value: unknown) => filtrar(key, "=", value),
      gt: (key: string, value: unknown) => filtrar(key, ">", value),
      gte: (key: string, value: unknown) => filtrar(key, ">=", value),
      is: (key: string, value: unknown) => { if (value !== null) throw new Error("Só null"); filtros.push(`${coluna(key)} is null`); return q; },
      order: (key: string, opts: { ascending: boolean }) => { ordenacao.push(`${coluna(key)} ${opts.ascending ? "asc" : "desc"}`); return q; },
      limit: (n: number) => { limite = ` limit ${n}`; return q; },
      update: (value: Record<string, unknown>) => { patch = value; return q; },
      maybeSingle: () => executar(true),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => executar(false).then(resolve, reject),
    };
    return q;
  };
  const rpc = async (name: string, p: Record<string, unknown>) => {
    if (name === "emit_event") {
      await pool.query("select emit_event($1,$2,$3,$4,$5,$6)", [p.p_event_type, p.p_entity_kind, p.p_entity_id, p.p_payload, p.p_metadata, p.p_organization_id]);
    } else if (name === "fn_passagem_devolvida") {
      await pool.query("select fn_passagem_devolvida($1,$2)", [p.p_organization_id, p.p_conversation_id]);
    } else if (name === "fn_conversation_assign") {
      await pool.query("select fn_conversation_assign($1,$2,$3,$4,$5,$6)", [p.p_organization_id, p.p_conversation_id, p.p_to_user_id, p.p_reason, p.p_expected_assignee, p.p_enforce_expected]);
    } else throw new Error(`RPC inesperada: ${name}`);
    return { data: null, error: null };
  };
  return { supabase: { from, rpc } as unknown as SupabaseClient, writes };
}

async function fixture() {
  const contact = randomUUID(), conversation = randomUUID(), inbound = randomUUID();
  await pool.query("insert into contacts(id,organization_id,display_name,force_human) values($1,$2,'Sintético',true)", [contact, GOV_ORG]);
  await pool.query("insert into conversations(id,organization_id,contact_id,channel_session_id,status) values($1,$2,$3,$4,'open')", [conversation, GOV_ORG, contact, GOV_SESSION]);
  await pool.query("select fn_conversation_assign($1,$2,$3,'claim',null,true)", [GOV_ORG, conversation, GOV_AGENT_A]);
  await pool.query("update conversations set assigned_at=now()-interval '2 hours',last_outbound_at=now()-interval '1 hour' where id=$1", [conversation]);
  await pool.query("insert into messages(id,organization_id,conversation_id,channel_session_id,contact_id,direction,type,body,sent_at) values($1,$2,$3,$4,$5,'inbound','text','Tenho uma dúvida',now())", [inbound, GOV_ORG, conversation, GOV_SESSION, contact]);
  await pool.query("select fn_mark_conversation_message($1,'inbound','Tenho uma dúvida',now())", [conversation]);
  const visto = (await pool.query("select to_json(c) c from conversations c where id=$1", [conversation])).rows[0].c as EstadoVisto;
  const c = cliente();
  const retomar = (manual = false) => devolverAtendimentoAoAgente({ supabase: c.supabase, pool, organizationId: GOV_ORG, actor: { type: "webhook_source", id: "teste" }, requestId: randomUUID() }, {
    conversationId: conversation, ...(manual ? {} : { origem: { automatica: { minutos: 10, visto } } }),
  });
  const efeitos = async () => {
    const eventos = (await pool.query("select event_type,count(*)::int n from event_log where organization_id=$1 and (payload->>'conversation_id'=$2 or entity_id=$2::uuid) group by event_type order by event_type", [GOV_ORG, conversation])).rows;
    const jobs = (await pool.query("select count(*)::int n from job_queue where organization_id=$1 and (contact_id=$2 or payload->>'conversation_id'=$3)", [GOV_ORG, contact, conversation])).rows[0].n;
    const contato = (await pool.query("select force_human from contacts where id=$1", [contact])).rows[0];
    return { eventos, jobs, contato };
  };
  return { contact, conversation, inbound, visto, retomar, efeitos, writes: c.writes };
}

describe("S7a: uma retomada automática por transição", () => {
  it("duas chamadas concorrentes persistem um despacho e uma resolução; perdedora não restaura a trava", async () => {
    const c = await fixture();
    const resultados = await Promise.all([c.retomar(), c.retomar()]);
    expect(resultados.filter(r => r.ok)).toHaveLength(1);
    expect(resultados.filter(r => !r.ok && r.erro === "assignment_conflict")).toHaveLength(1);
    const efeitos = await c.efeitos();
    expect(efeitos.eventos).toContainEqual({ event_type: "ai_agent.dispatch_requested", n: 1 });
    expect(efeitos.eventos).toContainEqual({ event_type: "ai.handoff_resolved", n: 1 });
    expect(efeitos.contato.force_human).toBe(false);
    expect(efeitos.jobs).toBe(0); // O produtor só emite; o dreno não roda nesta prova.
    expect(c.writes).toEqual([]); // Nenhuma compensação PostgREST fora da transação.
  });
  it("inbound entre seleção e troca aborta tudo, sem evento nem job", async () => {
    const c = await fixture();
    const antes = await c.efeitos();
    await pool.query("select fn_mark_conversation_message($1,'inbound','Outra pergunta',now()+interval '1 second')", [c.conversation]);
    expect(await c.retomar()).toMatchObject({ ok: false, erro: "assignment_conflict" });
    const efeitos = await c.efeitos();
    expect(efeitos.eventos).toEqual(antes.eventos); // Eventos da entrada já existiam; a tentativa não acrescenta nenhum.
    expect(efeitos.jobs).toBe(0);
    expect(efeitos.contato.force_human).toBe(true);
    expect(c.writes).toEqual([]);
  });
  it("cancelamento expirado usa a marca no snapshot e permite um único despacho", async () => {
    const c = await fixture();
    await pool.query("update conversations set metadata=jsonb_build_object('c01_human_control',jsonb_build_object('assigned_to_user_id',assigned_to_user_id,'assigned_at',assigned_at,'cancelled_at',now()-interval '11 minutes')) where id=$1", [c.conversation]);
    c.visto.human_control = (await pool.query("select metadata->'c01_human_control' marca from conversations where id=$1", [c.conversation])).rows[0].marca;
    const resultados = await Promise.all([c.retomar(), c.retomar()]);
    expect(resultados.filter(r => r.ok)).toHaveLength(1);
    expect((await c.efeitos()).eventos).toContainEqual({ event_type: "ai_agent.dispatch_requested", n: 1 });
  });
  it("devolução explícita remove a marca, preserva outros metadados e pede um turno", async () => {
    const c = await fixture();
    await pool.query("update conversations set metadata=jsonb_build_object('outra_chave','preservar','c01_human_control',jsonb_build_object('assigned_to_user_id',assigned_to_user_id,'assigned_at',assigned_at,'cancelled_at',now())) where id=$1", [c.conversation]);
    expect(await c.retomar(true)).toMatchObject({ ok: true });
    expect((await pool.query("select metadata from conversations where id=$1", [c.conversation])).rows[0].metadata).toEqual({ outra_chave: "preservar" });
    expect((await c.efeitos()).eventos).toContainEqual({ event_type: "ai_agent.dispatch_requested", n: 1 });
  });
});
