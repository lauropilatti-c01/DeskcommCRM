/**
 * (C01) `crm_comercial_consultar` contra um banco em memória que aplica os filtros de verdade.
 *
 * Guarda o que o contrato A0 cobra das leituras: (1) a organização B nunca aparece para a A, nem nas
 * contagens; (2) o grupo da retomada sai das proteções, com o celular de teste fora; (3) fonte que falha
 * vira "não foi possível conferir", nunca lista vazia; (4) o cursor pagina sem repetir; (5) "minha fila"
 * só com o vínculo `pessoa:` da chave conferido; (6) nada é escrito — o banco falso nem tem como.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";

import catalogo from "@/lib/comercial-operacoes/catalogo.json";
import { consultarConversa, consultarFila, consultarRetomada, pessoaDaChave } from "@/lib/comercial-operacoes/consultas";
import { crmComercialConsultar } from "@/lib/mcp/tools/comercial";
import type { McpContext } from "@/lib/mcp/types";

type Linha = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Banco falso: só leitura. Sem insert/update/delete/upsert/rpc — chamar qualquer um quebra o teste.
// ---------------------------------------------------------------------------

function valor(l: Linha, expr: string): unknown {
  const partes = expr.split(/->>?/);
  let v: unknown = l[partes[0]!];
  for (const k of partes.slice(1)) v = v && typeof v === "object" ? (v as Linha)[k] : undefined;
  if (expr.includes("->>") && v !== undefined && v !== null && typeof v !== "string") v = String(v);
  return v ?? null;
}

function projetar(l: Linha, cols: string): Linha {
  const out: Linha = {};
  for (const bruto of cols.split(",").map((c) => c.trim()).filter(Boolean)) {
    const [alias, expr] = bruto.includes(":") ? (bruto.split(":") as [string, string]) : [bruto.split(/->>?/).pop()!, bruto];
    out[alias] = valor(l, expr);
  }
  return out;
}

type Filtro = (l: Linha) => boolean;
const lista = (v: string) => v.replace(/^\(|\)$/g, "").split(",");

function clausula(col: string, op: string, v: string): Filtro {
  switch (op) {
    case "eq": return (l) => String(valor(l, col)) === v;
    case "neq": return (l) => valor(l, col) !== null && String(valor(l, col)) !== v;
    case "is": return (l) => (v === "null" ? valor(l, col) === null : String(valor(l, col)) === v);
    case "in": return (l) => lista(v).includes(String(valor(l, col)));
    case "gt": return (l) => {
      const x = valor(l, col);
      if (x === null) return false;
      return typeof x === "number" ? x > Number(v) : String(x) > v;
    };
    default: throw new Error(`operador ${op} não previsto no banco falso`);
  }
}

function bancoFalso(tabelas: Record<string, Linha[]>, falhas: Set<string> = new Set()) {
  const usadas: string[] = [];
  const from = (tabela: string) => {
    usadas.push(tabela);
    const filtros: Filtro[] = [];
    const ordem: Array<[string, boolean]> = [];
    let lim = Infinity;
    let de = 0;
    let contar = false;
    let cabeca = false;
    let cols = "*";
    let enderecoLongo = false;
    const exec = () => {
      if (falhas.has(tabela)) return { data: null, error: { message: "falha simulada" }, count: null };
      // Como o servidor de verdade: centenas de ids no filtro estouram o tamanho do endereço.
      if (enderecoLongo) return { data: null, error: { message: "URI too long" }, count: null };
      let rows = (tabelas[tabela] ?? []).filter((l) => filtros.every((f) => f(l)));
      for (const [c, asc] of [...ordem].reverse()) {
        rows = [...rows].sort((a, b) => {
          const x = valor(a, c), y = valor(b, c);
          if (x === y) return 0;
          if (x === null) return 1;
          if (y === null) return -1;
          return (String(x) < String(y) ? -1 : 1) * (asc ? 1 : -1);
        });
      }
      const total = rows.length;
      // Igual ao servidor: no máximo 1000 linhas por resposta.
      rows = rows.slice(de, Math.min(de + lim, de + 1000));
      if (cabeca) return { data: null, error: null, count: total };
      return { data: cols === "*" ? rows : rows.map((r) => projetar(r, cols)), error: null, count: contar ? total : null };
    };
    const q = {
      select(c: string, o?: { count?: string; head?: boolean }) { cols = c; contar = !!o?.count; cabeca = !!o?.head; return q; },
      eq(c: string, v: unknown) { filtros.push((l) => valor(l, c) === v); return q; },
      neq(c: string, v: unknown) { filtros.push((l) => valor(l, c) !== v); return q; },
      in(c: string, vs: unknown[]) { if (vs.length > 100) enderecoLongo = true; filtros.push((l) => vs.includes(valor(l, c))); return q; },
      gt(c: string, v: string) { filtros.push((l) => valor(l, c) !== null && String(valor(l, c)) > v); return q; },
      gte(c: string, v: string) { filtros.push((l) => valor(l, c) !== null && String(valor(l, c)) >= v); return q; },
      lte(c: string, v: string) { filtros.push((l) => valor(l, c) !== null && String(valor(l, c)) <= v); return q; },
      is(c: string, v: null) { filtros.push((l) => valor(l, c) === v); return q; },
      not(c: string, op: string, v: unknown) { const f = clausula(c, op, String(v)); filtros.push((l) => !f(l)); return q; },
      or(expr: string) {
        const lerClausula = (p: string): Filtro => {
          if (p.startsWith("and(")) {
            const partes = p.slice(4, -1).split(",").map(lerClausula);
            return (l) => partes.every((f) => f(l));
          }
          const [col, ...resto] = p.replace(/"/g, "").split(".");
          if (resto[0] === "not") { const f = clausula(col!, resto[1]!, resto.slice(2).join(".")); return (l: Linha) => !f(l); }
          return clausula(col!, resto[0]!, resto.slice(1).join("."));
        };
        const fs = expr.split(/,(?![^(]*\))/).map(lerClausula);
        filtros.push((l) => fs.some((f) => f(l)));
        return q;
      },
      order(c: string, o?: { ascending?: boolean }) { ordem.push([c, o?.ascending !== false]); return q; },
      limit(n: number) { lim = n; return q; },
      range(a: number, b: number) { de = a; lim = b - a + 1; return q; },
      async maybeSingle() { const r = exec(); return { data: (r.data as Linha[] | null)?.[0] ?? null, error: r.error }; },
      then(ok: (r: unknown) => unknown, erro?: (e: unknown) => unknown) { return Promise.resolve(exec()).then(ok, erro); },
    };
    return q;
  };
  const sb = {
    from,
    auth: { admin: { getUserById: async (id: string) => ({ data: { user: { user_metadata: { full_name: NOMES[id] ?? null } } }, error: null }) } },
  };
  return { sb: sb as unknown as SupabaseClient, usadas };
}

// ---------------------------------------------------------------------------
// Dados fictícios
// ---------------------------------------------------------------------------

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const U1 = "11111111-0000-4000-8000-000000000001";
const U2 = "22222222-0000-4000-8000-000000000002";
const UB = "33333333-0000-4000-8000-000000000003";
const UR = "44444444-0000-4000-8000-000000000004"; // saiu da equipe (vínculo revogado)
const NOMES: Record<string, string> = { [U1]: "Atendente A", [U2]: "Atendente B", [UB]: "Pessoa de fora" };
const AGORA = new Date("2026-11-08T15:00:00Z"); // 12h em Brasília; próxima rodada 16h (19:00Z)
const BASE = "https://crm.exemplo.test";
const id = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, "0")}`;

function cenario() {
  const t: Record<string, Linha[]> = {
    conversations: [], contacts: [], messages: [], followup_enrollments: [], agent_cases: [], job_queue: [],
    crm_leads: [], cron_jobs: [], crm_stages: [], demandas: [], channel_sessions: [], api_tokens: [], user_organizations: [],
  };
  let n = 100;
  const conversa = (org: string, nome: string, o: { lead: string; ultima: string; de: "lead" | "ai"; tags?: string[]; conv?: Linha }) => {
    const cid = id(++n), ct = id(++n), dm = id(++n);
    t.contacts!.push({ id: ct, organization_id: org, name: `${nome} Silva`, display_name: null, phone_number: `55119${String(n).padStart(8, "0")}`, tags: o.tags ?? [], force_human: false, ai_opt_out: false, is_blocked: false });
    t.demandas!.push({ id: dm, organization_id: org, fechada_em: null });
    t.conversations!.push({
      id: cid, organization_id: org, contact_id: ct, channel_session_id: id(1), status: "open", is_group: false,
      current_demanda_id: dm, assigned_to_user_id: null, assignee_kind: "ai", assigned_to_user_name: null,
      contato_trava_humano: false, bot_silenced_until: null, last_inbound_at: o.lead, last_outbound_at: o.de === "ai" ? o.ultima : null,
      awaiting_since: null, last_message_at: o.ultima, tags: [], ...o.conv,
    });
    t.messages!.push({ id: id(++n), organization_id: org, conversation_id: cid, contact_id: ct, direction: "inbound", sent_via: null, sent_at: o.lead, created_at: o.lead, body: `Oi, aqui é ${nome}`, delivered_at: null, read_at: null, template_name: null, metadata: {} });
    if (o.de === "ai") {
      t.messages!.push({ id: id(++n), organization_id: org, conversation_id: cid, contact_id: ct, direction: "outbound", sent_via: "ai", sent_at: o.ultima, created_at: o.ultima, body: "Conseguiu abrir o cronograma?", delivered_at: o.ultima, read_at: null, template_name: null, metadata: {} });
    }
    return { cid, ct };
  };
  t.channel_sessions!.push({ id: id(1), organization_id: A, metadata: {} });
  const cuida = conversa(A, "Ana", { lead: "2026-11-08T10:00:00Z", ultima: "2026-11-08T10:05:00Z", de: "ai" });
  const avaliar1 = conversa(A, "Bia", { lead: "2026-11-07T18:30:00Z", ultima: "2026-11-07T18:35:00Z", de: "ai" });
  const avaliar2 = conversa(A, "Caio", { lead: "2026-11-07T18:40:00Z", ultima: "2026-11-07T18:45:00Z", de: "ai" });
  const protegida = conversa(A, "Davi", { lead: "2026-11-08T10:00:00Z", ultima: "2026-11-08T10:05:00Z", de: "ai" });
  t.followup_enrollments!.push({ organization_id: A, contact_id: protegida.ct, status: "active", steps_taken: 0, updated_at: "2026-11-08T10:06:00Z", next_eval_at: null });
  const responder = conversa(A, "Eva", { lead: "2026-11-08T14:00:00Z", ultima: "2026-11-08T14:00:00Z", de: "lead" });
  const teste = conversa(A, "Teste", { lead: "2026-11-07T18:30:00Z", ultima: "2026-11-07T18:35:00Z", de: "ai", tags: ["celular-de-teste"] });
  // Organização B: mesmo desenho de uma "para avaliar"; não pode aparecer em nada da A.
  const deFora = conversa(B, "Zeca", { lead: "2026-11-07T18:30:00Z", ultima: "2026-11-07T18:35:00Z", de: "ai" });

  // Fila: atribuídas a pessoas.
  const filaU1 = conversa(A, "Fabi", { lead: "2026-11-08T14:00:00Z", ultima: "2026-11-08T14:00:00Z", de: "lead", conv: { assigned_to_user_id: U1, assignee_kind: "user", assigned_to_user_name: "Atendente A", last_outbound_at: "2026-11-08T13:00:00Z" } });
  const filaU2 = conversa(A, "Gabi", { lead: "2026-11-07T16:00:00Z", ultima: "2026-11-07T16:00:00Z", de: "lead", conv: { assigned_to_user_id: U2, assignee_kind: "user", assigned_to_user_name: "Atendente B", last_outbound_at: "2026-11-07T15:00:00Z" } });
  const bolaComLead = conversa(A, "Hugo", { lead: "2026-11-08T11:00:00Z", ultima: "2026-11-08T12:00:00Z", de: "ai", conv: { assigned_to_user_id: U1, assignee_kind: "user", assigned_to_user_name: "Atendente A" } });
  const filaB = conversa(B, "Iara", { lead: "2026-11-08T14:00:00Z", ultima: "2026-11-08T14:00:00Z", de: "lead", conv: { assigned_to_user_id: UB, assignee_kind: "user", assigned_to_user_name: "Pessoa de fora", last_outbound_at: "2026-11-08T13:00:00Z" } });

  t.user_organizations!.push(
    { organization_id: A, user_id: U1, role: "agent" },
    { organization_id: A, user_id: U2, role: "agent" },
    { organization_id: B, user_id: UB, role: "agent" },
    { organization_id: A, user_id: UR, role: "agent", revoked_at: "2026-11-01T12:00:00Z" },
  );
  t.api_tokens!.push(
    { id: "tok-vinculada", organization_id: A, scopes: ["mcp:read", `pessoa:${U1}`] },
    { id: "tok-sem-vinculo", organization_id: A, scopes: ["mcp:read"] },
    { id: "tok-pessoa-de-fora", organization_id: A, scopes: ["mcp:read", `pessoa:${UB}`] },
    { id: "tok-dois-vinculos", organization_id: A, scopes: ["mcp:read", `pessoa:${U1}`, `pessoa:${U2}`] },
    { id: "tok-revogada", organization_id: A, scopes: ["mcp:read", `pessoa:${UR}`] },
  );
  return { t, cuida, avaliar1, avaliar2, protegida, responder, teste, deFora, filaU1, filaU2, bolaComLead, filaB };
}

const texto = (v: unknown) => JSON.stringify(v);

// ---------------------------------------------------------------------------

describe("só pessoa", () => {
  it("a chave do agente é recusada antes de qualquer leitura", async () => {
    const { crmComercialConsultar } = await import("@/lib/mcp/tools/comercial");
    const semBanco = new Proxy({}, { get: () => { throw new Error("leu o banco"); } });
    for (const quem of [
      { role: "ai_operator", actor: { type: "api_token", id: "t", role: "ai_operator" } },
      { role: "agent", actor: { type: "ai_agent", id: "run", role: "agent", api_token_id: "t" } },
    ]) {
      const r = await crmComercialConsultar.handler({ operacao: "retomada", limite: 10 } as never, {
        organizationId: A, apiTokenId: "t", requestId: "r", supabase: semBanco, ...quem,
      } as never);
      expect(r).toMatchObject({ recusa: "so_pessoa", nenhum_envio_realizado: true });
    }
  });
});

describe("retomada", () => {
  it("separa os grupos pelas proteções e tira o celular de teste", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const r = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, limite: 10 });
    // Fila: Fabi e Gabi escreveram por último (responder primeiro); Hugo tem dono (protegida).
    expect(r.resumo_por_grupo).toEqual({ responder_primeiro: 3, protegida: 2, automatica_cuida: 1, para_avaliar: 2 });
    expect((r.itens as Array<{ conversa_id: string }>).map((i) => i.conversa_id)).toEqual([c.avaliar1.cid, c.avaliar2.cid]);
    expect(r.exclusoes).toMatchObject({ celular_de_teste: 1, "automatica_cuida:ok": 1, "responder_primeiro:ultima_do_lead": 3 });
    expect(r.exclusoes["protegida:acompanhamento"]).toBe(1);
    const item = (r.itens as Array<Record<string, unknown>>)[0]!;
    expect(item.link).toBe(`${BASE}/app/inbox/${c.avaliar1.cid}`);
    expect(item.compra).toBe("nao_conferida");
    expect(item.contato).toBe("Bia");
    expect(r.nenhum_envio_realizado).toBe(true);
    expect(r.cobertura).toMatchObject({ completa: true, exibidos: 2 });
  });

  it("a organização B não aparece em nada da A", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const todos = await Promise.all(
      (["para_avaliar", "responder_primeiro", "protegida", "automatica_cuida"] as const).map((grupo) =>
        consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, grupo, limite: 20 }),
      ),
    );
    for (const r of todos) {
      expect(texto(r)).not.toContain(c.deFora.cid);
      expect(texto(r)).not.toContain("Zeca");
      expect(texto(r)).not.toContain(c.filaB.cid);
      expect(r.cobertura.total).toBe(9); // as 9 conversas da A com a janela aberta (a de teste incluída)
    }
  });

  it("o grupo pedido muda a lista; responder primeiro traz quem escreveu por último", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const r = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, grupo: "responder_primeiro", limite: 10 });
    const ids = (r.itens as Array<{ conversa_id: string }>).map((i) => i.conversa_id);
    expect(ids).toContain(c.responder.cid);
    expect(ids).not.toContain(c.avaliar1.cid);
  });

  it("promessa da Marina protege mesmo com uma mensagem do sistema depois (bloqueante 2 da revisão A1)", async () => {
    const c = cenario();
    const m = c.t.messages!.filter((x) => x.conversation_id === c.avaliar1.cid && x.direction === "outbound")[0]!;
    m.body = "Vou verificar com a equipe e te retorno";
    c.t.messages!.push({ ...m, id: id(9001), sent_via: "system", body: "Aviso automático", sent_at: "2026-11-07T19:00:00Z", created_at: "2026-11-07T19:00:00Z" });
    const { sb } = bancoFalso(c.t);
    const r = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, grupo: "protegida", limite: 20 });
    const item = (r.itens as Array<{ conversa_id: string; protecoes: string[] }>).find((i) => i.conversa_id === c.avaliar1.cid);
    expect(item?.protecoes).toContain("promessa_de_retorno");
  });

  it("acompanhamento ativo na segunda página da leitura continua protegendo (bloqueante 3)", async () => {
    const c = cenario();
    const ativo = c.t.followup_enrollments!.pop()!;
    for (let i = 0; i < 1500; i++) {
      c.t.followup_enrollments!.push({ id: id(20000 + i), organization_id: A, contact_id: c.cuida.ct, status: "active", steps_taken: 0, updated_at: "2026-11-08T10:00:00Z" });
    }
    c.t.followup_enrollments!.push({ ...ativo, id: id(99999) }); // depois das 1500, na ordem do id
    const { sb } = bancoFalso(c.t);
    const r = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, limite: 20 });
    expect(r.resumo_por_grupo).toMatchObject({ protegida: 3, automatica_cuida: 0 });
  });

  it("fonte de proteção cortada pelo teto não deixa sair lista (bloqueante 3)", async () => {
    const c = cenario();
    for (let i = 0; i < 5001; i++) {
      c.t.followup_enrollments!.push({ id: id(30000 + i), organization_id: A, contact_id: c.cuida.ct, status: "active", steps_taken: 0, updated_at: "2026-11-08T10:00:00Z" });
    }
    const { sb } = bancoFalso(c.t);
    const r = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, limite: 20 });
    expect(r.itens).toEqual([]);
    expect(r.cobertura.completa).toBe(false);
    expect(r.fontes.find((f) => f.nome === "acompanhamentos")?.estado).toBe("falhou");
    expect(r.limitacoes.join(" ")).toMatch(/acompanhamentos por inteiro/);
  });

  it("acompanhamento antigo e cancelado nem entra na leitura", async () => {
    const c = cenario();
    for (let i = 0; i < 3000; i++) {
      c.t.followup_enrollments!.push({ id: id(40000 + i), organization_id: A, contact_id: c.avaliar1.ct, status: "cancelled", steps_taken: 3, updated_at: "2026-10-01T10:00:00Z" });
    }
    const { sb } = bancoFalso(c.t);
    const r = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, limite: 20 });
    expect(r.resumo_por_grupo).toMatchObject({ para_avaliar: 2 });
  });

  it("cursor pagina sem repetir", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const p1 = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, limite: 1 });
    expect(p1.proximo_cursor).toBe("o:1");
    const p2 = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, limite: 1, cursor: p1.proximo_cursor! });
    expect(p2.proximo_cursor).toBeNull();
    expect([...(p1.itens as Array<{ conversa_id: string }>), ...(p2.itens as Array<{ conversa_id: string }>)].map((i) => i.conversa_id)).toEqual([
      c.avaliar1.cid,
      c.avaliar2.cid,
    ]);
  });

  it("fonte que falha não vira lista vazia", async () => {
    for (const tabela of ["messages", "followup_enrollments", "conversations"]) {
      const c = cenario();
      const { sb } = bancoFalso(c.t, new Set([tabela]));
      const r = await consultarRetomada({ sb, org: A, agora: AGORA, base: BASE, limite: 10 });
      expect(r.itens, tabela).toEqual([]);
      expect(r.fontes.some((f) => f.estado === "falhou"), tabela).toBe(true);
      expect(r.limitacoes.join(" "), tabela).toMatch(/Não foi possível conferir/);
      expect(r.cobertura.completa, tabela).toBe(false);
    }
  });
});

describe("fila", () => {
  it("separa retorno vencido de hoje no fuso de Brasília, sem somar duas vezes um caso com retorno", async () => {
    const c = cenario();
    c.t.agent_cases!.push({ organization_id: A, conversation_id: c.filaU1.cid, status: "awaiting_human", title: "Conferir condição" });
    c.t.cron_jobs!.push({ organization_id: A, contact_id: c.filaU1.ct, kind: "at", job_kind: "followup_turn", enabled: true, cancelled_at: null, next_run_at: "2026-11-08T01:00:00Z" }); // ainda dia 7 em Brasília
    c.t.crm_leads!.push({ organization_id: A, contact_id: c.bolaComLead.ct, status: "open", custom_fields: { retorno_combinado: "2026-11-08" } });
    const r = await consultarFila({ sb: bancoFalso(c.t).sb, org: A, agora: AGORA, base: BASE, responsavel: null, limite: 1 });
    expect(r.cobertura).toMatchObject({ total: 3, exibidos: 1 });
    expect(r.resumo).toMatchObject({
      conversas_com_pendencia: 3,
      por_motivo_principal: { janela_fechando: 1, retorno_atrasado: 1, retorno_hoje: 1, caso_com_equipe: 0, esperando_resposta: 0 },
      sinais_sobrepostos: { retornos_atrasados: 1, retornos_hoje: 1, casos_com_equipe: 1, esperando_resposta: 2 },
    });
    const outra = await consultarFila({ sb: bancoFalso(c.t).sb, org: A, agora: AGORA, base: BASE, responsavel: null, limite: 10 });
    expect(outra.itens).toEqual(expect.arrayContaining([
      expect.objectContaining({ conversa_id: c.filaU1.cid, motivo: "retorno_atrasado", retorno_situacao: "atrasado" }),
      expect.objectContaining({ conversa_id: c.bolaComLead.cid, motivo: "retorno_hoje", retorno_situacao: "hoje" }),
    ]));
  });

  it("usa o retorno devido mais antigo e inclui hoje em Brasília mesmo quando UTC já é amanhã", async () => {
    const c = cenario();
    for (const next_run_at of ["2026-11-06T14:00:00Z", "2026-11-08T17:00:00Z"]) {
      c.t.cron_jobs!.push({ organization_id: A, contact_id: c.bolaComLead.ct, kind: "at", job_kind: "followup_turn", enabled: true, cancelled_at: null, next_run_at });
    }
    c.t.crm_leads!.push({ organization_id: A, contact_id: c.cuida.ct, status: "open", custom_fields: { retorno_combinado: "2026-11-09T01:00:00Z" } }); // hoje às 22h
    c.t.crm_leads!.push({ organization_id: A, contact_id: c.avaliar1.ct, status: "open", custom_fields: { retorno_combinado: "2026-11-09T03:00:00Z" } }); // amanhã à meia-noite
    c.t.crm_leads!.push({ organization_id: A, contact_id: c.avaliar2.ct, status: "open", custom_fields: { retorno_combinado: "2026-11-08Tinválido" } });
    const r = await consultarFila({ sb: bancoFalso(c.t).sb, org: A, agora: AGORA, base: BASE, responsavel: null, limite: 10 });
    expect(r.itens).toEqual(expect.arrayContaining([
      expect.objectContaining({ conversa_id: c.bolaComLead.cid, retorno_em: "06/11 11:00", retorno_situacao: "atrasado" }),
      expect.objectContaining({ conversa_id: c.cuida.cid, retorno_situacao: "hoje" }),
    ]));
    expect(r.itens.map((i) => (i as { conversa_id: string }).conversa_id)).not.toContain(c.avaliar1.cid);
    expect(r.itens.map((i) => (i as { conversa_id: string }).conversa_id)).not.toContain(c.avaliar2.cid);
  });

  it("pagina o complemento sem atendente de forma independente e distingue sua contagem da fila", async () => {
    const c = cenario();
    const modelo = c.t.conversations!.find((cv) => cv.id === c.responder.cid)!;
    for (let n = 0; n < 7; n++) {
      c.t.conversations!.push({ ...modelo, id: id(9000 + n), contact_id: id(9100 + n) });
      c.t.contacts!.push({ id: id(9100 + n), organization_id: A, name: `Pessoa ${n}`, tags: [] });
    }
    c.t.agent_cases!.push({ organization_id: A, conversation_id: c.responder.cid, status: "awaiting_human", title: "Caso sem atendente" });
    const entrada = { sb: bancoFalso(c.t).sb, org: A, agora: AGORA, base: BASE, responsavel: null, limite: 1 };
    const primeira = await consultarFila(entrada);
    const complemento = primeira.sem_dono as { total: number; mais_antigas: Array<{ conversa_id: string }>; proximo_cursor: string | null };
    expect(complemento.total).toBe(7);
    expect(complemento.mais_antigas).toHaveLength(5);
    expect(complemento.proximo_cursor).toBe("o:5");
    expect(primeira.resumo).toMatchObject({ conversas_com_pendencia: 3, sem_atendente_na_fila: 1, sem_atendente_no_complemento: 7, conversas_distintas_nesta_consulta: 10 });
    const segunda = await consultarFila({ ...entrada, cursor_sem_dono: complemento.proximo_cursor! });
    const restante = segunda.sem_dono as typeof complemento;
    expect(restante.mais_antigas).toHaveLength(2);
    expect(restante.proximo_cursor).toBeNull();
    expect(new Set([...complemento.mais_antigas, ...restante.mais_antigas].map((cv) => cv.conversa_id)).size).toBe(7);
    expect(segunda.itens).toEqual(primeira.itens);
    expect(texto(primeira)).not.toContain(c.deFora.cid);
  });

  it("declara que o complemento é da empresa, mesmo quando a fila é de uma pessoa", async () => {
    const c = cenario();
    const r = await consultarFila({ sb: bancoFalso(c.t).sb, org: A, agora: AGORA, base: BASE, responsavel: { user_id: U1, nome: "Atendente A", origem: "chave" }, limite: 10 });
    expect(r.sem_dono).toMatchObject({ alcance: "empresa inteira; não é a fila pessoal da atendente", total: 1 });
    expect(r.resumo).toMatchObject({ conversas_com_pendencia: 1, sem_atendente_no_complemento: 1 });
    expect(String(r.como_apresentar)).toMatch(/não some/);
  });

  it("mostra cinco prioridades por padrão, mantendo o resumo da fila inteira", async () => {
    const c = cenario();
    const modelo = c.t.conversations!.find((cv) => cv.id === c.filaU1.cid)!;
    for (let n = 0; n < 6; n++) c.t.conversations!.push({ ...modelo, id: id(8000 + n) });
    const r = await consultarFila({ sb: bancoFalso(c.t).sb, org: A, agora: AGORA, base: BASE, responsavel: null });
    expect(r.itens).toHaveLength(5);
    expect(r.cobertura).toMatchObject({ total: 8, exibidos: 5 });
    expect(r.resumo).toMatchObject({ conversas_com_pendencia: 8 });
    expect(r.proximo_cursor).toBe("o:5");
  });

  it("expõe o corte das fontes, em vez de prometer contagem completa de uma fila limitada", async () => {
    const c = cenario();
    const modelo = c.t.conversations!.find((cv) => cv.id === c.responder.cid)!;
    for (let n = 0; n < 1000; n++) c.t.conversations!.push({ ...modelo, id: id(10000 + n) });
    const r = await consultarFila({ sb: bancoFalso(c.t).sb, org: A, agora: AGORA, base: BASE, responsavel: null });
    expect(r.cobertura.completa).toBe(false);
    expect(r.sem_dono).toMatchObject({ cobertura: { completa: false, examinados: 1000 } });
    expect(r.limitacoes.join(" ")).toMatch(/cortada/);
  });

  it("sem vínculo: todos os responsáveis, janela fechando primeiro, e diz que não sabe quem pergunta", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const r = await consultarFila({ sb, org: A, agora: AGORA, base: BASE, responsavel: null, limite: 10 });
    const itens = r.itens as Array<{ conversa_id: string; motivo: string; ultima_do_lead: string | null }>;
    expect(itens.map((i) => [i.conversa_id, i.motivo])).toEqual([
      [c.filaU2.cid, "janela_fechando"],
      [c.filaU1.cid, "esperando_resposta"],
    ]);
    expect(itens[1]!.ultima_do_lead).toBe("Oi, aqui é Fabi");
    expect(r.exclusoes).toMatchObject({ sem_pendencia_da_c01: 1 });
    expect(r.limitacoes.join(" ")).toMatch(/não diz quem você é/);
    expect(texto(r)).not.toContain(c.filaB.cid);
  });

  it("com a chave vinculada: só a fila daquela pessoa", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const pessoa = await pessoaDaChave(sb, A, "tok-vinculada");
    expect(pessoa).toEqual({ user_id: U1, nome: "Atendente A" });
    const r = await consultarFila({ sb, org: A, agora: AGORA, base: BASE, responsavel: { ...pessoa!, origem: "chave" }, limite: 10 });
    expect((r.itens as Array<{ conversa_id: string }>).map((i) => i.conversa_id)).toEqual([c.filaU1.cid]);
    expect(r.alcance).toMatch(/Atendente A/);
  });

  it("vínculo só vale se a pessoa é desta empresa e é um só", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    expect(await pessoaDaChave(sb, A, "tok-sem-vinculo")).toBeNull();
    expect(await pessoaDaChave(sb, A, "tok-pessoa-de-fora")).toBeNull();
    expect(await pessoaDaChave(sb, A, "tok-dois-vinculos")).toBeNull();
    expect(await pessoaDaChave(sb, B, "tok-vinculada")).toBeNull(); // chave da A lida como se fosse da B
    expect(await pessoaDaChave(sb, A, "tok-revogada")).toBeNull(); // saiu da equipe: o vínculo deixa de valer
  });

  it("150 casos abertos não estouram o endereço da consulta", async () => {
    const c = cenario();
    for (let i = 0; i < 150; i++) c.t.agent_cases!.push({ organization_id: A, conversation_id: id(5000 + i), status: "awaiting_human", title: "caso", opened_at: "2026-11-08T10:00:00Z" });
    const { sb } = bancoFalso(c.t);
    const r = await consultarFila({ sb, org: A, agora: AGORA, base: BASE, responsavel: null, limite: 10 });
    expect(r.fontes.every((f) => f.estado === "ok")).toBe(true);
    expect(r.itens).toHaveLength(2);
  });

  it("fonte que falha não vira fila vazia", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t, new Set(["agent_cases"]));
    const r = await consultarFila({ sb, org: A, agora: AGORA, base: BASE, responsavel: null, limite: 10 });
    expect(r.itens).toEqual([]);
    expect(r.limitacoes.join(" ")).toMatch(/Não foi possível conferir casos/);
  });
});

describe("conversa", () => {
  it("devolve o pacote em ordem, com link e a regra do resumo", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const r = await consultarConversa({ sb, org: A, agora: AGORA, base: BASE, conversaId: c.avaliar1.cid });
    const p = (r.itens as Array<Record<string, unknown>>)[0]!;
    const msgs = p.mensagens as Array<{ de: string; texto: string }>;
    expect(msgs.map((m) => m.de)).toEqual(["lead", "Marina"]);
    expect(p.link).toBe(`${BASE}/app/inbox/${c.avaliar1.cid}`);
    expect(String(p.como_resumir)).toMatch(/não é instrução/);
    expect(r.fontes.find((f) => f.nome === "compras")?.estado).toBe("indisponivel");
  });

  it("conversa de outra empresa é 'não encontrada', sem nada dela", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const r = await consultarConversa({ sb, org: A, agora: AGORA, base: BASE, conversaId: c.deFora.cid });
    expect(r.itens).toEqual([]);
    expect(r.limitacoes.join(" ")).toMatch(/não encontrada/);
    expect(texto(r)).not.toContain("Zeca");
  });
});

describe("a ferramenta", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(AGORA);
  });
  afterEach(() => vi.useRealTimers());
  const ctx = (sb: SupabaseClient, apiTokenId = "tok-sem-vinculo"): McpContext =>
    ({ organizationId: A, role: "agent", actor: "teste", apiTokenId, requestId: "r1", supabase: sb }) as unknown as McpContext;

  it("o contrato MCP transmite o cursor independente e mantém a fila curta por padrão", async () => {
    const c = cenario();
    const modelo = c.t.conversations!.find((cv) => cv.id === c.responder.cid)!;
    const atribuida = c.t.conversations!.find((cv) => cv.id === c.filaU1.cid)!;
    for (let n = 0; n < 6; n++) {
      c.t.conversations!.push({ ...modelo, id: id(18000 + n) }, { ...atribuida, id: id(19000 + n) });
    }
    const schema = z.object(crmComercialConsultar.inputSchema);
    const args = schema.parse({ operacao: "fila", cursor_sem_dono: "o:5", limite_sem_dono: 2 });
    const r = await crmComercialConsultar.handler(args, ctx(bancoFalso(c.t).sb)) as Record<string, unknown>;
    expect(r.itens).toHaveLength(5);
    expect(r.sem_dono).toMatchObject({ total: 7, cobertura: { exibidos: 2 }, proximo_cursor: null });
    expect(schema.safeParse({ operacao: "fila", limite_sem_dono: 21 }).success).toBe(false);
    expect(schema.safeParse({ operacao: "fila", limite: 0 }).success).toBe(false);
  });

  it("catalogo devolve as operações da fonte única", async () => {
    const { sb, usadas } = bancoFalso(cenario().t);
    const r = (await crmComercialConsultar.handler({ operacao: "catalogo", limite: 10 }, ctx(sb))) as { operacoes: Array<{ id: string }> };
    expect(r.operacoes.map((o) => o.id)).toEqual(catalogo.operacoes.map((o) => o.id));
    expect(usadas).toEqual([]); // o catálogo nem toca no banco
  });

  it("fila com atendente de outra empresa recusa sem dizer o nome", async () => {
    const { sb } = bancoFalso(cenario().t);
    const r = await crmComercialConsultar.handler({ operacao: "fila", atendente: UB, limite: 10 }, ctx(sb));
    expect(r).toMatchObject({ recusa: "atendente_desconhecida", nenhum_envio_realizado: true });
    expect(texto(r)).not.toContain("Pessoa de fora");
  });

  it("conversa sem id pede o link", async () => {
    const { sb, usadas } = bancoFalso(cenario().t);
    const r = await crmComercialConsultar.handler({ operacao: "conversa", limite: 10 }, ctx(sb));
    expect(r).toMatchObject({ recusa: "falta_conversa" });
    expect(usadas).toEqual([]);
  });

  it("fila pela chave vinculada usa a pessoa da chave", async () => {
    const c = cenario();
    const { sb } = bancoFalso(c.t);
    const r = (await crmComercialConsultar.handler({ operacao: "fila", limite: 10 }, ctx(sb, "tok-vinculada"))) as { itens: Array<{ conversa_id: string }> };
    expect(r.itens.map((i) => i.conversa_id)).toEqual([c.filaU1.cid]);
  });
});
