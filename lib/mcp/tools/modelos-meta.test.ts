/* eslint-disable @typescript-eslint/no-explicit-any -- respostas das ferramentas lidas campo a campo */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pessoaDaChave = vi.fn();
vi.mock("@/lib/comercial-operacoes/consultas", () => ({ pessoaDaChave: (...a: unknown[]) => pessoaDaChave(...a) }));
vi.mock("@/lib/channels/meta/session", () => ({
  metaSessionForOrg: async () => ({ id: "sessao-1", organizationId: "org-1", wabaId: "waba-1", phoneNumberId: "fone-1" }),
}));
vi.mock("@/lib/channels/meta/credentials", () => ({
  resolveMetaCreds: async () => ({ phoneNumberId: "fone-1", token: "tk-da-sessao-0123456789", graphVersion: "v23.0", source: "session" }),
}));

import type { McpContext } from "../types";
import { catalogEntry } from "./catalog";
import { crmCriarModeloMeta, crmListarModelosMeta, ESCOPO_CRIAR_MODELO_META } from "./modelos-meta";
import { createHash } from "node:crypto";
import { validarRascunho } from "@/lib/channels/meta/template-management";

const ORG = "22222222-2222-4222-8222-222222222222";
const TOKEN = "33333333-3333-4333-8333-333333333333";

interface Espelho {
  upserts: unknown[];
  filtros: Array<[string, unknown]>;
}

function ctx(espelho: Espelho, linhas: unknown[] = [], ator: McpContext["actor"] = { type: "api_token", id: TOKEN, role: "agent" }): McpContext {
  const q: Record<string, unknown> = {};
  for (const m of ["select", "order", "limit"]) q[m] = () => q;
  q.eq = (c: string, v: unknown) => (espelho.filtros.push([c, v]), q);
  q.is = (c: string, v: unknown) => (espelho.filtros.push([c, v]), q);
  q.maybeSingle = async () => ({ data: chaveDaSessao, error: null });
  q.ilike = (c: string, v: unknown) => (espelho.filtros.push([c, v]), q);
  q.then = (ok: (v: unknown) => void) => ok({ data: linhas, error: null });
  return {
    organizationId: ORG,
    role: ator.type === "ai_agent" ? "ai_operator" : "agent",
    actor: ator,
    apiTokenId: TOKEN,
    requestId: "req-1",
    supabase: {
      from: () => ({
        ...q,
        upsert: async (linha: unknown) => (espelho.upserts.push(linha), { error: null }),
      }),
    },
  } as unknown as McpContext;
}

const ENTRADA = {
  nome: "retomada_teste",
  idioma: "pt_BR",
  categoria: "MARKETING" as const,
  corpo: "Oi {{1}}, a turma ainda tem vaga.",
  exemplos: ["Maria"],
  confirmar: false,
};

const resposta = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

let chaveDaSessao: unknown = null;
let chamadas: Array<{ url: string; init?: RequestInit }>;
let respostas: Response[];
beforeEach(() => {
  pessoaDaChave.mockReset().mockResolvedValue({ user_id: "u-1", nome: "Atendente Teste" });
  chaveDaSessao = null;
  chamadas = [];
  respostas = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    chamadas.push({ url, init });
    return respostas.shift() ?? resposta(200, { data: [] });
  });
});
afterEach(() => vi.unstubAllGlobals());

const posts = () => chamadas.filter((c) => c.init?.method === "POST");
const novoEspelho = (): Espelho => ({ upserts: [], filtros: [] });

describe("permissão das ferramentas de modelos da Meta", () => {
  it("escopo próprio para criar, fora de mcp:write, e as duas só para pessoa", () => {
    expect(crmCriarModeloMeta.requiresScope).toBe(ESCOPO_CRIAR_MODELO_META);
    expect(ESCOPO_CRIAR_MODELO_META).toBe("meta_templates:write");
    expect(crmListarModelosMeta.requiresScope).toBe("mcp:read");
    expect(catalogEntry("crm_criar_modelo_meta")?.apenasHumano).toBe(true);
    expect(catalogEntry("crm_listar_modelos_meta")?.apenasHumano).toBe(true);
  });

  it.each([
    ["criar", () => crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho(), [], { type: "ai_agent", id: "run", role: "ai_operator", api_token_id: TOKEN }))],
    ["listar", () => crmListarModelosMeta.handler({ conferir_na_meta: false, idioma: "pt_BR", limite: 50 }, ctx(novoEspelho(), [], { type: "ai_agent", id: "run", role: "ai_operator", api_token_id: TOKEN }))],
  ])("%s recusa o agente de atendimento sem tocar na Meta", async (_n, chamar) => {
    expect(await chamar()).toMatchObject({ recusa: "so_pessoa", nenhum_envio_realizado: true });
    expect(chamadas).toHaveLength(0);
    expect(pessoaDaChave).not.toHaveBeenCalled();
  });

  it("chave sem vínculo com pessoa não cria nem consulta", async () => {
    pessoaDaChave.mockResolvedValue(null);
    expect(await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))).toMatchObject({ recusa: "chave_sem_pessoa" });
    expect(chamadas).toHaveLength(0);
  });

  it("chave pessoal sem vínculo, com a concessão individual: prévia e lista com o nome da chave", async () => {
    pessoaDaChave.mockResolvedValue(null);
    chaveDaSessao = { name: "CRM - Dono", scopes: ["mcp:read", "mcp:write", "role:admin", ESCOPO_CRIAR_MODELO_META] };
    const e = novoEspelho();
    const r: any = await crmCriarModeloMeta.handler(ENTRADA, ctx(e));
    expect(r).toMatchObject({ pessoa: "CRM - Dono", etapa: "previa", nenhum_envio_realizado: true });
    expect(e.filtros).toEqual(expect.arrayContaining([["id", TOKEN], ["organization_id", ORG], ["revoked_at", null]]));
    expect(await crmListarModelosMeta.handler({ conferir_na_meta: false, idioma: "pt_BR", limite: 50 }, ctx(novoEspelho()))).toMatchObject({ pessoa: "CRM - Dono" });
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ["sem a concessão", ["mcp:read", "mcp:write", "role:admin"]],
    ["chave de agente com a concessão", ["mcp:read", "actor:ai_agent", ESCOPO_CRIAR_MODELO_META]],
    ["operador com a concessão", ["mcp:read", "role:ai_operator", ESCOPO_CRIAR_MODELO_META]],
    ["e vínculo pessoa: recusado (pessoa inativa) com a concessão", ["mcp:read", "pessoa:55555555-5555-4555-8555-555555555555", ESCOPO_CRIAR_MODELO_META]],
  ])("chave sem vínculo %s: recusa sem tocar na Meta", async (_n, scopes) => {
    pessoaDaChave.mockResolvedValue(null);
    chaveDaSessao = { name: "CRM - Outra", scopes };
    expect(await crmListarModelosMeta.handler({ conferir_na_meta: false, idioma: "pt_BR", limite: 50 }, ctx(novoEspelho()))).toMatchObject({ recusa: "chave_sem_pessoa" });
    expect(await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))).toMatchObject({ recusa: "chave_sem_pessoa" });
    expect(chamadas).toHaveLength(0);
  });
});

describe("crm_criar_modelo_meta: prévia e confirmação", () => {
  it("a prévia não envia nada e devolve o texto com os exemplos e um código", async () => {
    const r = (await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))) as Record<string, any>;
    expect(r.etapa).toBe("previa");
    expect(r.previa.como_chega_com_os_exemplos).toBe("Oi Maria, a turma ainda tem vaga.");
    expect(r.codigo_de_confirmacao).toMatch(/^[0-9A-F]{16}$/);
    expect(posts()).toHaveLength(0);
  });

  it("rascunho inválido volta os erros sem consultar a Meta", async () => {
    const r = (await crmCriarModeloMeta.handler({ ...ENTRADA, exemplos: [] }, ctx(novoEspelho()))) as Record<string, any>;
    expect(r.recusa).toBe("rascunho_invalido");
    expect(r.erros.join(" ")).toContain("exemplo");
    expect(chamadas).toHaveLength(0);
  });

  it("confirmar sem código, com código errado ou com conteúdo mudado não envia", async () => {
    const e = novoEspelho();
    const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(e))) as Record<string, any>;
    const codigo = previa.codigo_de_confirmacao as string;
    for (const tentativa of [
      { ...ENTRADA, confirmar: true },
      { ...ENTRADA, confirmar: true, codigo_de_confirmacao: "0000000000" },
      { ...ENTRADA, corpo: "Oi {{1}}, a turma ainda tem vagas!", confirmar: true, codigo_de_confirmacao: codigo },
      { ...ENTRADA, categoria: "UTILITY" as const, confirmar: true, codigo_de_confirmacao: codigo },
    ]) {
      expect(await crmCriarModeloMeta.handler(tentativa, ctx(e))).toMatchObject({ recusa: "previa_diferente_ou_vencida" });
    }
    expect(posts()).toHaveLength(0);
    expect(e.upserts).toHaveLength(0);
  });

  it("código calculado fora do servidor (hash sem o segredo) não cria", async () => {
    const v = validarRascunho(ENTRADA);
    if (!v.ok) throw new Error("fixture inválida");
    const janela = Math.floor(Date.now() / (30 * 60 * 1000));
    const forjado = createHash("sha256")
      .update(JSON.stringify([ORG, TOKEN, "waba-1", ENTRADA.nome, ENTRADA.idioma, ENTRADA.categoria, v.componentes, janela]))
      .digest("hex");
    for (const c of [forjado.slice(0, 10), forjado.slice(0, 16)]) {
      respostas = [resposta(200, { data: [] }), resposta(200, { id: "criado-sem-previa", status: "PENDING" })];
      const r = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: c.toUpperCase() }, ctx(novoEspelho()));
      expect(r).toMatchObject({ recusa: "previa_diferente_ou_vencida" });
    }
    expect(posts()).toHaveLength(0);
  });

  it("código fora do formato (acento, minúscula de outro alfabeto, tamanho) é recusado sem quebrar", async () => {
    for (const c of ["ÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉ", "0123456789ABCDEÉ", "0123456789ABCDEF0", "ＡＢＣＤ０１２３４５６７８９ＡＢ"]) {
      expect(await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: c }, ctx(novoEspelho()))).toMatchObject({
        recusa: "previa_diferente_ou_vencida",
      });
    }
    expect(posts()).toHaveLength(0);
  });

  it("código emitido com outro segredo de servidor não vale", async () => {
    const antes = process.env.INTERNAL_SECRET;
    try {
      process.env.INTERNAL_SECRET = "segredo-do-servidor-a-0123456789";
      const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))) as Record<string, any>;
      process.env.INTERNAL_SECRET = "segredo-do-servidor-b-0123456789";
      chamadas = [];
      const r = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, ctx(novoEspelho()));
      expect(r).toMatchObject({ recusa: "previa_diferente_ou_vencida" });
      expect(posts()).toHaveLength(0);
    } finally {
      if (antes === undefined) delete process.env.INTERNAL_SECRET;
      else process.env.INTERNAL_SECRET = antes;
    }
  });

  it("conferência acha o nome com outro texto: espelha o texto da Meta e diz que já existia", async () => {
    const e = novoEspelho();
    const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(e))) as Record<string, any>;
    const real = [{ type: "BODY", text: "Outro texto aprovado de outra operação." }];
    chamadas = [];
    respostas = [
      resposta(200, { data: [] }),
      resposta(500, { error: { message: "indisponível" } }),
      resposta(200, { data: [{ id: "existente", name: ENTRADA.nome, language: ENTRADA.idioma, status: "APPROVED", category: "UTILITY", components: real }] }),
    ];
    const r = (await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, ctx(e))) as Record<string, any>;
    expect(r).toMatchObject({ desfecho: "ja_existia", conteudo_diferente_do_pedido: true, estado: "APPROVED" });
    expect(r.mensagem).toContain("A lista do CRM mostra o texto que está na Meta");
    expect(r.mensagem).not.toMatch(/nada foi enviado/i);
    expect(posts()).toHaveLength(1);
    expect(e.upserts).toHaveLength(1);
    expect((e.upserts[0] as any).components).toEqual(real);
  });

  it("a credencial refletida pela Meta não sai no resultado da ferramenta", async () => {
    const eco = (status: number) => resposta(status, { error: { message: "Invalid OAuth token: tk-da-sessao-0123456789" } });
    respostas = [eco(401)];
    const lista = await crmListarModelosMeta.handler({ nome: "retomada_teste", conferir_na_meta: true, idioma: "pt_BR", limite: 50 }, ctx(novoEspelho()));
    const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))) as Record<string, any>;
    respostas = [eco(401)];
    const criar = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, ctx(novoEspelho()));
    respostas = [resposta(200, { data: [] }), eco(400)];
    const recusada = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, ctx(novoEspelho()));
    for (const r of [lista, criar, recusada]) expect(JSON.stringify(r)).not.toContain("tk-da-sessao-0123456789");
    expect(JSON.stringify(recusada)).toContain("[credencial]");
  });

  it("código de outra chave não vale", async () => {
    const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))) as Record<string, any>;
    const outra = { ...ctx(novoEspelho()), apiTokenId: "44444444-4444-4444-8444-444444444444" } as McpContext;
    const r = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, outra);
    expect(r).toMatchObject({ recusa: "previa_diferente_ou_vencida" });
    expect(posts()).toHaveLength(0);
  });

  it("código vencido (mais de duas janelas de 30 min) não vale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-10T03:00:00Z"));
      const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))) as Record<string, any>;
      vi.setSystemTime(new Date("2026-11-10T03:59:00Z"));
      const ainda = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, ctx(novoEspelho()));
      expect(ainda).not.toMatchObject({ recusa: "previa_diferente_ou_vencida" });
      vi.setSystemTime(new Date("2026-11-10T04:01:00Z"));
      chamadas = [];
      const vencido = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, ctx(novoEspelho()));
      expect(vencido).toMatchObject({ recusa: "previa_diferente_ou_vencida" });
      expect(posts()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("com o código da prévia, envia uma vez e grava no espelho como em análise", async () => {
    const e = novoEspelho();
    const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(e))) as Record<string, any>;
    chamadas = [];
    respostas = [resposta(200, { data: [] }), resposta(200, { id: "987", status: "PENDING", category: "MARKETING" })];
    const r = (await crmCriarModeloMeta.handler(
      { ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao.toLowerCase() },
      ctx(e),
    )) as Record<string, any>;
    expect(r).toMatchObject({ desfecho: "criado", estado: "PENDING", nenhum_envio_a_cliente: true, lista_atualizada: true, pessoa: "Atendente Teste" });
    expect(posts()).toHaveLength(1);
    expect(e.upserts).toHaveLength(1);
    expect(e.upserts[0]).toMatchObject({
      organization_id: ORG,
      channel_session_id: "sessao-1",
      waba_id: "waba-1",
      name: "retomada_teste",
      language: "pt_BR",
      status: "PENDING",
    });
  });

  it("conta da Meta ilegível na confirmação: recusa clara, nada enviado", async () => {
    const previa = (await crmCriarModeloMeta.handler(ENTRADA, ctx(novoEspelho()))) as Record<string, any>;
    chamadas = [];
    respostas = [resposta(500, { error: { message: "fora" } })];
    const r = await crmCriarModeloMeta.handler({ ...ENTRADA, confirmar: true, codigo_de_confirmacao: previa.codigo_de_confirmacao }, ctx(novoEspelho()));
    expect(r).toMatchObject({ recusa: "conferencia_falhou" });
    expect(posts()).toHaveLength(0);
  });
});

describe("crm_listar_modelos_meta", () => {
  const LINHA = {
    name: "retomada_preco",
    language: "pt_BR",
    status: "APPROVED",
    category: "MARKETING",
    rejected_reason: null,
    quality_score: "GREEN",
    parameter_format: "POSITIONAL",
    components: [
      { type: "HEADER", format: "IMAGE" },
      { type: "BODY", text: "Oi {{1}}, o valor é {{2}}." },
      { type: "BUTTONS", buttons: [{ type: "URL", text: "Ver turma", url: "https://x/{{1}}" }] },
    ],
    synced_at: "2026-11-09T23:00:00Z",
  };

  it("lê o espelho da empresa, com estado, texto, variáveis e mídia, sem chamar a Meta", async () => {
    const e = novoEspelho();
    const r = (await crmListarModelosMeta.handler({ estado: "APPROVED", conferir_na_meta: false, idioma: "pt_BR", limite: 50 }, ctx(e, [LINHA]))) as Record<string, any>;
    expect(e.filtros).toEqual([["organization_id", ORG], ["status", "APPROVED"]]);
    expect(r.total).toBe(1);
    expect(r.modelos[0]).toMatchObject({
      nome: "retomada_preco",
      estado_em_portugues: "aprovado",
      cabecalho: { midia: "IMAGE" },
      corpo: "Oi {{1}}, o valor é {{2}}.",
      botoes: [{ tipo: "URL", texto: "Ver turma" }],
    });
    expect(r.modelos[0].variaveis.length).toBeGreaterThanOrEqual(3);
    expect(chamadas).toHaveLength(0);
  });

  it("conferir na Meta exige o nome e lê o estado de agora", async () => {
    expect(await crmListarModelosMeta.handler({ conferir_na_meta: true, idioma: "pt_BR", limite: 50 }, ctx(novoEspelho()))).toMatchObject({ recusa: "falta_nome" });
    respostas = [resposta(200, { data: [{ id: "1", name: "retomada_preco", language: "pt_BR", status: "REJECTED", rejected_reason: "PROMOTIONAL", components: [] }] })];
    const r = (await crmListarModelosMeta.handler({ nome: "retomada_preco", conferir_na_meta: true, idioma: "pt_BR", limite: 50 }, ctx(novoEspelho(), [LINHA]))) as Record<string, any>;
    expect(r.na_meta).toMatchObject({ existe: true, estado: "REJECTED", estado_em_portugues: "recusado pela Meta" });
    expect(posts()).toHaveLength(0);
  });
});
