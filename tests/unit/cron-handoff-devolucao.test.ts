import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * O CRON DE DEVOLUÇÃO NÃO TEM REGRA PRÓPRIA: ele lê quem venceu e chama a
 * MESMA função do botão da tela. E, como todo cron daqui, só deixa rastro de
 * rodada quando fez alguma coisa.
 *
 * O que se prova, nas duas direções:
 *   - conversa vencida, sessão com agente → `devolverAtendimentoAoAgente` é
 *     chamada com a origem automática e o prazo, e a rodada audita;
 *   - nada vencido → zero chamadas, zero linhas de auditoria;
 *   - sem o segredo → 403 e nenhum acesso ao banco;
 *   - conflito de atribuição: a corrida benigna é ignorada, o erro de banco
 *     que veste o mesmo código de erro NÃO é (ver o par de casos no fim);
 *   - o predicado que escolhe as organizações casa as linhas certas (o último
 *     bloco — era o único elo da cadeia sem prova).
 */

const SEGREDO = "segredo-do-cron";
const ORG = "22222222-2222-4222-8222-222222222222";
const SESSAO = "33333333-3333-4333-8333-333333333333";
const VENCIDA = "44444444-4444-4444-8444-444444444444";
const RECENTE = "55555555-5555-4555-8555-555555555555";
const AGENTE = "66666666-6666-4666-8666-666666666666";

const min = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const devolver = vi.fn();
const auditar = vi.fn();
const erroDeLog = vi.fn();
let acessosAoBanco = 0;

interface Banco {
  organizations: Array<{ id: string; status?: string; settings: unknown }>;
  conversations: Array<Record<string, unknown>>;
  ai_agents: Array<Record<string, unknown>>;
  ai_routers: Array<Record<string, unknown>>;
  agent_cases: Array<Record<string, unknown>>;
  messages: Array<Record<string, unknown>>;
}
let banco: Banco;
/** Chamado na releitura do caso por conversa (logo antes da devolução): muda o banco no meio do lote. */
let aoReler: (() => void) | null;
/** Tabela cuja leitura o dublê faz falhar (prova de que a rodada não devolve às cegas). */
let tabelaComErro: string | null;

/** Um filtro que o código de produção pediu ao PostgREST, como ele o pediu. */
interface Filtro {
  metodo: "not" | "is" | "in" | "eq" | "gt" | "order";
  args: unknown[];
}
let filtrosPorTabela: Record<string, Filtro[]>;

/** SQL NULL — distinto do `null` do JSON, e é justamente aí que `->` e `->>` divergem. */
const SQL_NULL = Symbol("SQL NULL");
const ehSqlNull = (v: unknown): boolean => v === SQL_NULL;

/**
 * As semânticas do PostgREST para `coluna->a->b` e `coluna->a->>b`:
 *   - `->` navega em jsonb e PRESERVA o `null` do JSON (que não é SQL NULL);
 *   - `->>` extrai texto e converte o `null` do JSON em SQL NULL;
 *   - chave ausente, ou navegar dentro de algo que não é objeto, dá SQL NULL.
 */
function navegarJsonb(coluna: string, linha: Record<string, unknown>): unknown {
  const partes = coluna.split(/(->>|->)/);
  let atual: unknown = linha[partes[0] ?? ""];
  if (atual === undefined) return SQL_NULL;
  for (let i = 1; i < partes.length; i += 2) {
    const seta = partes[i];
    const chave = partes[i + 1] ?? "";
    if (atual === null || typeof atual !== "object") return SQL_NULL;
    const proximo = (atual as Record<string, unknown>)[chave];
    if (proximo === undefined) return SQL_NULL;
    if (seta === "->>") {
      // `->>` extrai TEXTO e ENCERRA o caminho. Encadear depois dele
      // (`a->>b->c`) é erro de tipo no Postgres — `operator does not exist:
      // text -> unknown` —, então o PostgREST devolveria erro e a rodada
      // viraria 500, não "algumas linhas a menos". Estourar aqui em vez de
      // seguir avaliando impede este avaliador de inventar uma resposta
      // plausível para uma consulta que nem roda.
      if (i + 2 < partes.length) throw new Error(`caminho jsonb inválido: ${coluna}`);
      return proximo === null
        ? SQL_NULL
        : typeof proximo === "string"
          ? proximo
          : JSON.stringify(proximo);
    }
    atual = proximo;
  }
  return atual;
}

function passa(f: Filtro, linha: Record<string, unknown>): boolean {
  const [coluna, a, b] = f.args as [string, unknown, unknown];
  switch (f.metodo) {
    case "not": {
      // Um filtro que este avaliador não modela precisa ESTOURAR, nunca passar
      // batido: um `every` que devolve true para o desconhecido transforma
      // "não medi" em "está certo", e a prova abaixo viraria decoração.
      const v = navegarJsonb(coluna, linha);
      if (a === "in" && typeof b === "string" && /^\(.*\)$/.test(b)) {
        // C01: `not in` do PostgREST, lista "(a,b)"; NULL não passa (como no Postgres).
        return !ehSqlNull(v) && !b.slice(1, -1).split(",").includes(String(v));
      }
      if (a !== "is" || b !== null) throw new Error(`not(${String(a)}) não modelado`);
      return !ehSqlNull(v);
    }
    case "gt": {
      // C01: comparação de instantes (as colunas comparadas aqui são timestamptz); NULL não passa.
      const v = navegarJsonb(coluna, linha);
      return !ehSqlNull(v) && Date.parse(String(v)) > Date.parse(String(a));
    }
    case "order":
      return true;
    case "is":
      if (a !== null) throw new Error(`is(${String(a)}) não modelado`);
      return ehSqlNull(navegarJsonb(coluna, linha));
    case "eq":
      return navegarJsonb(coluna, linha) === a;
    case "in":
      return (a as unknown[]).includes(navegarJsonb(coluna, linha));
  }
}

function aplicar(
  filtros: readonly Filtro[],
  linhas: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return linhas.filter((linha) => filtros.every((f) => passa(f, linha)));
}

/**
 * C01: `order` do PostgREST, chave por chave (desc põe NULL primeiro, asc por último, como o
 * Postgres). Só em `messages`, onde a última mensagem do lead decide a devolução.
 */
function ordenar(
  filtros: readonly Filtro[],
  linhas: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const chaves = filtros
    .filter((f) => f.metodo === "order")
    .map((f) => ({ coluna: f.args[0] as string, asc: (f.args[1] as { ascending?: boolean } | undefined)?.ascending !== false }));
  return [...linhas].sort((x, y) => {
    for (const { coluna, asc } of chaves) {
      const vx = navegarJsonb(coluna, x);
      const vy = navegarJsonb(coluna, y);
      if (ehSqlNull(vx) && ehSqlNull(vy)) continue;
      if (ehSqlNull(vx)) return asc ? 1 : -1;
      if (ehSqlNull(vy)) return asc ? -1 : 1;
      const cmp = String(vx) < String(vy) ? -1 : String(vx) > String(vy) ? 1 : 0;
      if (cmp !== 0) return asc ? cmp : -cmp;
    }
    return 0;
  });
}

// `vi.mock` é içado acima das constantes: o segredo vai literal aqui e em `SEGREDO`.
vi.mock("@/lib/env", () => ({ env: { INTERNAL_CRON_SECRET: "segredo-do-cron", INTERNAL_SECRET: "" } }));
vi.mock("@/lib/audit", () => ({ audit: (...a: unknown[]) => auditar(...a) }));
vi.mock("@/lib/logger", () => ({
  logger: { error: (...a: unknown[]) => erroDeLog(...a), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/escalacao/retomada", async () => ({
  // C01: a idade é a de verdade, para o teste seguir a regra da retomada se ela mudar.
  IDADE_MAXIMA_DA_PENDENTE_MS: (
    await vi.importActual<typeof import("@/lib/escalacao/retomada")>("@/lib/escalacao/retomada")
  ).IDADE_MAXIMA_DA_PENDENTE_MS,
  devolverAtendimentoAoAgente: (...a: unknown[]) => devolver(...a),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (tabela: keyof Banco) => {
      acessosAoBanco++;
      const filtros: Filtro[] = [];
      filtrosPorTabela[tabela] = filtros;
      const registrar =
        (metodo: Filtro["metodo"]) =>
        (...args: unknown[]) => {
          filtros.push({ metodo, args });
          return chain;
        };
      // Em `organizations` o dublê APLICA o que o route.ts pediu — é o predicado
      // sob prova. Nas demais tabelas o filtro fino continua sendo no-op de
      // propósito: lá quem escolhe é a regra pura (`selecionarVencidas`), e é ela
      // que os casos de cima vigiam.
      const resolver = (limite = Infinity) => {
        if (
          tabela === "agent_cases" &&
          filtros.some((f) => f.metodo === "eq" && f.args[0] === "conversation_id")
        ) {
          aoReler?.();
        }
        return Promise.resolve(
          tabela === tabelaComErro
            ? { data: null, error: { message: "fetch failed" } }
            : {
                data:
                  tabela === "organizations"
                    ? aplicar(filtros, banco.organizations)
                    : tabela === "conversations"
                      ? // Aplica os filtros modelados (org, status, is_group); o `.or`
                        // segue no-op — quem corta a faixa é `selecionarVencidas`.
                        aplicar(filtros, banco.conversations)
                      : tabela === "messages"
                        ? // C01: mensagens da conversa: filtros, ordem e limite do banco.
                          ordenar(filtros, aplicar(filtros, banco.messages)).slice(0, limite)
                      : tabela === "ai_agents" || tabela === "agent_cases"
                        ? // C01: pausa/modo do agente e estado do caso são filtros do banco.
                          aplicar(filtros, banco[tabela]).slice(0, limite)
                        : banco[tabela],
                error: null,
              },
        );
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain: any = {
        select: () => chain,
        not: registrar("not"),
        in: registrar("in"),
        is: registrar("is"),
        eq: registrar("eq"),
        or: () => chain,
        // `gte` não corta neste dublê (cada caso tem uma vencida só). `gt` corta e `order`
        // reordena (só em `messages`): a última mensagem do lead e a resposta depois dela são a prova.
        gte: () => chain,
        gt: registrar("gt"),
        order: registrar("order"),
        limit: (n: number) => resolver(n),
        then: (res: (v: unknown) => unknown) => resolver().then(res),
      };
      return chain;
    },
  }),
}));

import { GET } from "@/app/api/v1/cron/handoff-devolucao/route";
import { lerPrazoDeDevolucaoMinutos } from "@/lib/escalacao/devolucao-automatica";

function chamar(segredo = SEGREDO): Promise<Response> {
  return GET(
    new NextRequest("http://local/api/v1/cron/handoff-devolucao", {
      headers: segredo ? { authorization: `Bearer ${segredo}` } : {},
    }),
  );
}

function conversa(id: string, minutosParada: number): Record<string, unknown> {
  return {
    id,
    organization_id: ORG,
    channel_session_id: SESSAO,
    status: "pending",
    assignee_kind: "user",
    assigned_to_user_id: null,
    assigned_at: null,
    bot_silenced_until: "infinity",
    last_handoff_at: min(minutosParada),
    last_outbound_at: null,
    status_changed_at: min(minutosParada),
    is_group: false,
  };
}

beforeEach(() => {
  devolver.mockReset();
  auditar.mockReset();
  erroDeLog.mockReset();
  acessosAoBanco = 0;
  filtrosPorTabela = {};
  tabelaComErro = null;
  aoReler = null;
  devolver.mockResolvedValue({ ok: true, conversationId: VENCIDA, jaEstavaComOAgente: false });
  banco = {
    organizations: [{ id: ORG, status: "active", settings: { routing: { handoff_return_after_minutes: 60 } } }],
    conversations: [conversa(VENCIDA, 61), conversa(RECENTE, 20)],
    ai_agents: [
      {
        id: AGENTE,
        organization_id: ORG,
        published_version_id: "v",
        operation_mode: "automatic",
        // sem `paused_at`: coluna ausente é SQL NULL neste dublê (`null` seria o null do JSON)
        ai_agent_versions: { channel_session_id: SESSAO, status: "published" },
      },
    ],
    ai_routers: [],
    agent_cases: [],
    messages: [],
  };
});

describe("GET /api/v1/cron/handoff-devolucao", () => {
  it("sem o segredo: 403, e o banco nem é aberto", async () => {
    const res = await chamar("");
    expect(res.status).toBe(403);
    expect(acessosAoBanco).toBe(0);
    expect(devolver).not.toHaveBeenCalled();
  });

  it("devolve SÓ a vencida, pela função compartilhada, com a origem automática — e audita a rodada", async () => {
    const res = await chamar();
    expect(res.status).toBe(200);
    const corpo = (await res.json()) as { data: Record<string, number> };
    expect(corpo.data).toEqual({ organizacoes: 1, examinadas: 2, devolvidas: 1, falhas: 0 });

    expect(devolver).toHaveBeenCalledTimes(1);
    const [deps, input] = devolver.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(deps.organizationId).toBe(ORG);
    expect(deps.actor).toEqual({ type: "webhook_source", id: "cron:handoff-devolucao" });
    expect(input).toEqual({
      conversationId: VENCIDA,
      origem: {
        automatica: {
          minutos: 60,
          // C01: o estado visto vai junto — a troca só acontece se ele ainda vale.
          visto: {
            status: "pending",
            assignee_kind: "user",
            assigned_to_user_id: null,
            assigned_to_user_name: null,
            assigned_at: null,
            bot_silenced_until: "infinity",
            last_handoff_at: (banco.conversations[0] as { last_handoff_at: string }).last_handoff_at,
            last_handoff_reason: null,
            last_outbound_at: null,
            last_inbound_at: null,
            human_control: null,
          },
        },
      },
    });

    expect(auditar).toHaveBeenCalledTimes(1);
    expect(auditar.mock.calls[0]?.[0]).toMatchObject({
      action: "conversation.handoff_auto_return_run",
      metadata: { devolvidas: 1 },
    });
  });

  it("I4: grupo de WhatsApp com humano, vencido, NÃO é devolvido ao automático", async () => {
    const GRUPO_VENCIDO = "cccccccc-0000-4000-8000-0000000000a1";
    banco.conversations = [{ ...conversa(GRUPO_VENCIDO, 600), is_group: true }];
    const res = await chamar();
    expect(res.status).toBe(200);
    expect(filtrosPorTabela.conversations).toContainEqual({ metodo: "eq", args: ["is_group", false] });
    expect(devolver).not.toHaveBeenCalled();
    const corpo = (await res.json()) as { data: Record<string, number> };
    expect(corpo.data.examinadas).toBe(0);
  });

  it("nada vencido: nenhuma devolução e nenhuma linha de auditoria", async () => {
    banco.conversations = [conversa(RECENTE, 20)];
    const res = await chamar();
    expect(res.status).toBe(200);
    expect(devolver).not.toHaveBeenCalled();
    expect(auditar).not.toHaveBeenCalled();
  });

  it("organização sem o prazo: nem lê as conversas (IA-06 de sempre)", async () => {
    banco.organizations = [{ id: ORG, status: "active", settings: { routing: {} } }];
    const res = await chamar();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: Record<string, number> }).data.organizacoes).toBe(0);
    expect(devolver).not.toHaveBeenCalled();
    expect(auditar).not.toHaveBeenCalled();
  });

  it("C01: organização parada com prazo: nem lê as conversas", async () => {
    banco.organizations = [
      { id: ORG, status: "suspended", settings: { routing: { handoff_return_after_minutes: 60 } } },
    ];
    const res = await chamar();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: Record<string, number> }).data.organizacoes).toBe(0);
    expect(devolver).not.toHaveBeenCalled();
  });

  it("sessão sem agente publicado nem roteador: a vencida fica com a pessoa", async () => {
    banco.ai_agents = [];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01: vencida com caso esperando a equipe NÃO volta; caso resolvido não segura", async () => {
    banco.agent_cases = [{ organization_id: ORG, conversation_id: VENCIDA, status: "awaiting_human" }];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();

    devolver.mockClear();
    banco.agent_cases = [
      { organization_id: ORG, conversation_id: VENCIDA, status: "resolved" },
      { organization_id: ORG, conversation_id: VENCIDA, status: "cancelled" },
    ];
    await chamar();
    expect(devolver).toHaveBeenCalledTimes(1);
  });

  it("C01: caso escalado também segura", async () => {
    banco.agent_cases = [{ organization_id: ORG, conversation_id: VENCIDA, status: "escalated" }];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01: caso esperando o lead também segura (só vira 'esperando a equipe', nunca sai do aberto)", async () => {
    banco.agent_cases = [{ organization_id: ORG, conversation_id: VENCIDA, status: "awaiting_lead" }];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01: agente pausado ou assistido não recebe a conversa", async () => {
    banco.ai_agents = [{ ...banco.ai_agents[0], paused_at: min(10) }];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();

    const { paused_at: _pausa, ...semPausa } = banco.ai_agents[0] as Record<string, unknown>;
    banco.ai_agents = [{ ...semPausa, operation_mode: "assisted" }];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  const doLead = (body: string) => ({ organization_id: ORG, conversation_id: VENCIDA, direction: "inbound", body });

  const ha = (horas: number) => new Date(Date.now() - horas * 3_600_000).toISOString();
  let seq = 0;
  const msg = (direction: "inbound" | "outbound", horas: number, type = "text") => ({
    id: `m${++seq}`, organization_id: ORG, conversation_id: VENCIDA, direction, type, body: "oi", sent_at: ha(horas), created_at: ha(horas),
  });
  const doLeadEm = (horas: number, type = "text") => msg("inbound", horas, type);
  const daEquipeEm = (horas: number) => msg("outbound", horas);
  const fica = async () => { await chamar(); expect(devolver).not.toHaveBeenCalled(); };
  const volta = async () => { await chamar(); expect(devolver).toHaveBeenCalledTimes(1); };

  it("C01 (09/11): lead sem resposta há mais de 23 h — fica com a equipe (o agente não responderia e ela sumiria da fila)", async () => {
    banco.messages = [doLeadEm(30)];
    await fica();
  });

  it("C01 (09/11): pergunta velha sem resposta seguida de reação — fica", async () => {
    banco.messages = [doLeadEm(30), doLeadEm(29, "reaction")];
    await fica();
  });

  it("C01 (09/11): pergunta velha sem resposta seguida de mensagem de sistema — fica", async () => {
    banco.messages = [doLeadEm(30), doLeadEm(29, "system")];
    await fica();
  });

  it("C01 (09/11): pergunta recente sem resposta seguida de reação — fica (a devolução não pediria turno)", async () => {
    banco.messages = [doLeadEm(2), doLeadEm(1, "reaction")];
    await fica();
  });

  it("C01 (09/11): mensagem velha já respondida depois — volta", async () => {
    banco.messages = [doLeadEm(30), daEquipeEm(29)];
    await volta();
  });

  it("C01 (09/11): pergunta respondida e depois só reação — volta (nada pendente)", async () => {
    banco.messages = [doLeadEm(3), daEquipeEm(2), doLeadEm(1, "reaction")];
    await volta();
  });

  it("C01 (09/11): resposta da equipe ANTES da pergunta velha não conta — fica", async () => {
    banco.messages = [daEquipeEm(31), doLeadEm(30)];
    await fica();
  });

  it("C01 (09/11): a última é a mais nova pela data, não pela ordem da lista — pergunta recente volta", async () => {
    banco.messages = [doLeadEm(30), doLeadEm(2)];
    await volta();
  });

  it("C01 (09/11): mensagem sem resposta dentro das 23 h — volta (a devolução pede o turno)", async () => {
    banco.messages = [doLeadEm(2)];
    await volta();
  });

  it("C01 (09/11): reação velha isolada não é mensagem pendente — volta", async () => {
    banco.messages = [doLeadEm(30, "reaction")];
    await volta();
  });

  it("C01 (09/11): leitura da resposta que falha não devolve", async () => {
    banco.messages = [doLeadEm(30)];
    tabelaComErro = "messages";
    await fica();
  });

  it("C01 achado 1: o lead pediu uma pessoa por texto durante o atendimento humano — fica", async () => {
    banco.messages = [doLead("oi, quero falar com uma pessoa por favor")];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01 bloqueante 1: 51 mensagens com o pedido na 51ª — cobertura incompleta, fica", async () => {
    banco.messages = [
      ...Array.from({ length: 50 }, (_, i) => doLead(`mensagem ${i}`)),
      doLead("quero falar com uma pessoa"),
    ];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01 bloqueante 1: 50 mensagens sem pedido — lido tudo, volta", async () => {
    banco.messages = Array.from({ length: 50 }, (_, i) => doLead(`mensagem ${i}`));
    await chamar();
    expect(devolver).toHaveBeenCalledTimes(1);
  });

  it("C01 achado 1: negação não é pedido — 'não quero falar com atendente' volta", async () => {
    banco.messages = [doLead("não quero falar com atendente, pode seguir por aqui")];
    await chamar();
    expect(devolver).toHaveBeenCalledTimes(1);
  });

  it("C01 achado 1: passagem gravada como pedido de pessoa (requested_human) — fica", async () => {
    banco.conversations = [{ ...conversa(VENCIDA, 61), last_handoff_reason: "requested_human" }];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01 achado 2: roteador ativo cujos destinos estão pausados não é destino — fica", async () => {
    banco.ai_agents = [{ ...banco.ai_agents[0], paused_at: min(10) }];
    banco.ai_routers = [
      {
        organization_id: ORG,
        channel_session_id: SESSAO,
        is_active: true,
        fallback_agent_id: AGENTE,
        ai_router_members: [{ agent_id: AGENTE }],
      },
    ];
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01 achado 2: roteador com um membro apto (fora da sessão) conta — volta", async () => {
    banco.ai_agents = [
      { ...banco.ai_agents[0], ai_agent_versions: { channel_session_id: null, status: "published" } },
    ];
    banco.ai_routers = [
      {
        organization_id: ORG,
        channel_session_id: SESSAO,
        is_active: true,
        fallback_agent_id: null,
        ai_router_members: [{ agent_id: AGENTE }],
      },
    ];
    await chamar();
    expect(devolver).toHaveBeenCalledTimes(1);
  });

  it("C01 achado 3: caso aberto entre a seleção e a devolução — fica", async () => {
    aoReler = () => {
      banco.agent_cases = [{ organization_id: ORG, conversation_id: VENCIDA, status: "awaiting_human" }];
    };
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01 achado 3: agente pausado entre a seleção e a devolução — fica", async () => {
    aoReler = () => {
      banco.ai_agents = [{ ...banco.ai_agents[0], paused_at: min(0) }];
    };
    await chamar();
    expect(devolver).not.toHaveBeenCalled();
  });

  it("C01 achado 3: releitura que falha não devolve — conta falha e audita", async () => {
    tabelaComErro = "messages";
    const corpo = (await (await chamar()).json()) as { data: Record<string, number> };
    expect(devolver).not.toHaveBeenCalled();
    expect(corpo.data).toMatchObject({ devolvidas: 0, falhas: 1 });
    expect(auditar).toHaveBeenCalledTimes(1);
  });

  it("C01: leitura dos casos que falha derruba a rodada — 500 e nada devolvido", async () => {
    tabelaComErro = "agent_cases";
    const res = await chamar();
    expect(res.status).toBe(500);
    expect(devolver).not.toHaveBeenCalled();
  });

  /**
   * O PAR ABAIXO É UM SÓ ASSUNTO: `assignment_conflict` sai de quatro pontos de
   * `devolverAtendimentoAoAgente` e só um deles é corrida. Classificar pelo
   * `erro` sozinho junta os quatro — e o pior deles (o erro ao limpar
   * `force_human`, que deixa a conversa fora da fila humana com a IA já dona e
   * muda) saía com `falhas: 0`, sem auditoria e sem uma linha de log.
   *
   * O discriminador é o `detalhe`, e quem o produz é `retomada.ts`; que a
   * corrida volte SEM ele e os erros de banco COM ele está preso em
   * `tests/unit/escalacao-retomada.test.ts`. Estes dois casos provam o outro
   * lado do contrato: que o cron o LÊ.
   */
  it("corrida pura (conflito sem detalhe) não é falha: a pessoa assumiu e ganhou", async () => {
    devolver.mockResolvedValue({ ok: false, erro: "assignment_conflict" });
    const corpo = (await (await chamar()).json()) as { data: Record<string, number> };
    expect(corpo.data).toMatchObject({ devolvidas: 0, falhas: 0 });
    expect(auditar).not.toHaveBeenCalled();
    expect(erroDeLog).not.toHaveBeenCalled();
  });

  it("conflito COM detalhe é defeito de banco, não corrida: conta como falha, loga e audita", async () => {
    devolver.mockResolvedValue({
      ok: false,
      erro: "assignment_conflict",
      detalhe: "deadlock detected",
    });
    const corpo = (await (await chamar()).json()) as { data: Record<string, number> };
    expect(corpo.data).toMatchObject({ devolvidas: 0, falhas: 1 });
    // A rodada com efeito (ainda que só de falha) tem de deixar rastro: sem esta
    // linha o defeito é indistinguível de uma varredura vazia.
    expect(auditar).toHaveBeenCalledTimes(1);
    expect(auditar.mock.calls[0]?.[0]).toMatchObject({
      action: "conversation.handoff_auto_return_run",
      metadata: { falhas: 1 },
    });
    expect(erroDeLog).toHaveBeenCalledTimes(1);
    expect(erroDeLog.mock.calls[0]?.[1]).toMatchObject({
      conversation_id: VENCIDA,
      erro: "assignment_conflict",
      detalhe: "deadlock detected",
    });
  });

  // #2379: o contato "sempre atendimento humano" recusa a devolução a cada tick,
  // de propósito. Contá-lo como falha faria o cron reclamar para sempre de um
  // estado que a operação pediu.
  it("contato 'sempre atendimento humano' é recusa esperada: não é falha, não loga erro, não audita", async () => {
    devolver.mockResolvedValue({ ok: false, erro: "contato_sempre_humano" });
    const corpo = (await (await chamar()).json()) as { data: Record<string, number> };
    expect(devolver).toHaveBeenCalledTimes(1);
    expect(corpo.data).toMatchObject({ devolvidas: 0, falhas: 0 });
    expect(auditar).not.toHaveBeenCalled();
    expect(erroDeLog).not.toHaveBeenCalled();
  });
});

/**
 * O ELO QUE NENHUM CASO ACIMA EXERCIA.
 *
 * `prazosPorOrganizacao` reduz as organizações NO BANCO com
 * `.not("settings->routing->handoff_return_after_minutes", "is", null)` e depois
 * confere o valor de novo em memória (`lerPrazoDeDevolucaoMinutos`). O predicado
 * é, portanto, só um redutor — e a única coisa que ele não pode fazer é cortar
 * uma linha que o leitor aceitaria: aí a organização some da varredura, o prazo
 * que alguém ligou na tela nunca dispara, e ninguém fica sabendo, porque a
 * rodada responde 200 com `organizacoes: 0` e não audita (varredura vazia não é
 * mutação). Falha em silêncio, que é a pior.
 *
 * A régua sai do `route.ts`: o dublê CAPTURA o predicado que o código de
 * produção aplicou e este bloco o avalia contra formas conhecidas de `settings`.
 * Nada aqui repete a string do filtro — se ela mudar, é a avaliação que muda.
 */
describe("o predicado que escolhe as organizações", () => {
  let filtroDasOrganizacoes: Filtro[];

  beforeEach(async () => {
    await chamar();
    filtroDasOrganizacoes = filtrosPorTabela.organizations ?? [];
  });

  const sobrevive = (settings: unknown): boolean =>
    aplicar(filtroDasOrganizacoes, [{ id: ORG, settings }]).length === 1;

  const ACEITAS_PELO_LEITOR: Array<{ nome: string; settings: unknown }> = [
    { nome: "prazo no piso da faixa", settings: { routing: { handoff_return_after_minutes: 5 } } },
    { nome: "prazo no meio da faixa", settings: { routing: { handoff_return_after_minutes: 60 } } },
    { nome: "prazo no teto da faixa", settings: { routing: { handoff_return_after_minutes: 1440 } } },
    {
      nome: "prazo ao lado de outras chaves de routing",
      settings: { routing: { handoff_return_after_minutes: 30, modo: "round_robin" }, branding: {} },
    },
  ];

  it("controle positivo: o predicado existe e de fato CORTA linha", () => {
    // Sem isto a prova seguinte seria vazia — um dublê que não aplicasse filtro
    // nenhum a passaria inteira, e é exatamente essa a cegueira que este bloco
    // veio consertar.
    expect(filtroDasOrganizacoes.length).toBeGreaterThan(0);
    expect(sobrevive({ routing: {} })).toBe(false);
    expect(sobrevive({})).toBe(false);
    expect(sobrevive(null)).toBe(false);
  });

  it.each(ACEITAS_PELO_LEITOR)(
    "não corta a linha boa: $nome",
    ({ settings }: { settings: unknown }) => {
      // A premissa do caso: o leitor em memória aceitaria esta organização.
      expect(lerPrazoDeDevolucaoMinutos(settings)).not.toBeNull();
      // Logo o predicado do banco tem de entregá-la. Inverter `not`/`is`, errar
      // o caminho jsonb ou encadear `->>` no meio derruba esta linha.
      expect(sobrevive(settings)).toBe(true);
    },
  );

  it("o prazo gravado como null explícito chega ao leitor (é `->`, não `->>`)", () => {
    const settings = { routing: { handoff_return_after_minutes: null } };
    // Com `->` o `null` do JSON não é SQL NULL, então a linha passa pelo banco e
    // é o leitor quem a descarta. Com `->>` ela sairia já no PostgREST. As duas
    // rotas dão o MESMO desfecho de produto (esta org não tem prazo dos dois
    // jeitos) — esta asserção existe para que trocar o operador seja decisão
    // registrada, não deriva silenciosa.
    expect(sobrevive(settings)).toBe(true);
    expect(lerPrazoDeDevolucaoMinutos(settings)).toBeNull();
  });

  it("a divisão de trabalho é essa: o banco corta a ausência, a memória corta a faixa", () => {
    // Fora da faixa o predicado NÃO corta (o valor existe) — quem corta é
    // `lerPrazoDeDevolucaoMinutos`. Registrar isso impede que alguém "conserte"
    // o filtro tentando checar faixa em jsonb, que é onde ele passaria a cortar
    // linha boa por engano.
    const curto = { routing: { handoff_return_after_minutes: 2 } };
    expect(sobrevive(curto)).toBe(true);
    expect(lerPrazoDeDevolucaoMinutos(curto)).toBeNull();
  });
});
