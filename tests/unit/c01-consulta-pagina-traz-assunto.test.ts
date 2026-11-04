/**
 * (C01, diagnóstico do 295) A PROJEÇÃO EXPLÍCITA DO TEXTO DA `c01.agente_pagina` TRAZ ASSUNTO E PODE_AFIRMAR.
 *
 * No 295 o modelo pediu as colunas da `agente_pagina` sem `assunto`: a linha do preço aprovado
 * deixou de ser texto afirmável e até a mensagem de preço literal da base saiu com três trechos
 * vetados pela `valor_em_dinheiro`. A consulta (`crm_query_external_data`) passa a pedir também
 * `assunto` e `pode_afirmar` ao banco, só os que a view tem, quando a projeção explícita inclui
 * `texto_para_o_lead`. Os valores vêm da base; a trava não muda. O banco é simulado pelo dialeto,
 * que devolve só as colunas pedidas, como o select. Nomes e valores são fictícios (regra do C01.md).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/external-db/acesso", () => ({ abrirAcesso: vi.fn() }));

import { abrirAcesso } from "@/lib/external-db/acesso";
import type { Dialeto } from "@/lib/external-db/dialeto";
import type { ColunasDaTabela } from "@/lib/external-db/introspeccao";
import type { ConexaoExterna, PedidoDeLeitura } from "@/lib/external-db/types";
import {
  ASSUNTOS_PADRAO_DO_TEXTO_AFIRMAVEL,
  COLUNAS_PADRAO_DO_TEXTO_AFIRMAVEL,
  textosAfirmaveisNoResultado,
} from "@/lib/agent-engine/guardrails/texto-afirmavel";
import { trechosDeDinheiro } from "@/lib/agent-engine/guardrails/valor-em-dinheiro";
import { crmQueryExternalData } from "@/lib/mcp/tools/dados-externos";
import type { McpContext } from "@/lib/mcp/types";

const dialeto = {
  listarTabelas: vi.fn(),
  colunasDaTabela: vi.fn(),
  lerTabela: vi.fn(),
  catalogoCompleto: vi.fn(),
} satisfies { [K in keyof Dialeto]: ReturnType<typeof vi.fn> };

const CONEXAO: ConexaoExterna = {
  id: "conn-1",
  organizationId: "org-1",
  dbType: "postgres",
  label: "Base",
  host: "db.exemplo.com",
  port: 5432,
  database: "base",
  username: "leitor",
  password: "segredo",
  sslMode: "require",
  maxRows: 200,
  maxFilters: 20,
  maxResponseBytes: 30_000,
  chaveDoCliente: null,
  sourceMode: "all",
  fontes: [],
  versao: "2026-10-15T00:00:00.000Z",
};

function ctxFake(): McpContext {
  const chain = {
    select: () => chain,
    eq: () => chain,
    order: async () => ({ data: [{ id: "conn-1", label: "Base" }], error: null }),
  };
  return {
    organizationId: "org-1",
    role: "agent",
    actor: { type: "ai_agent", id: "agent-1" },
    apiTokenId: "tok-1",
    requestId: "req-1",
    supabase: { from: () => chain },
  } as unknown as McpContext;
}

// A lista da organização, com o preço aprovado (a do laboratório).
const COLUNAS = { ...COLUNAS_PADRAO_DO_TEXTO_AFIRMAVEL, assuntos: [...ASSUNTOS_PADRAO_DO_TEXTO_AFIRMAVEL, "preco_aprovado"] };
const PRECO =
  "Dá pra parcelar em até 12x no cartão, com parcelas a partir de R$ 49,90.\n\n" +
  "Pra você ter uma ideia, isso dá cerca de R$ 2 por dia.";
const LINHA: Record<string, unknown> = {
  enfase_id: "enfase_exemplo",
  plano_id: "plano_exemplo",
  assunto: "preco_aprovado",
  pode_afirmar: true,
  texto_para_o_lead: PRECO,
  link_cartao: "https://lp.exemplo.com.br/plano?nivel=tecnico",
};

/** O banco: a view tem as colunas de `linhas[0]` e devolve só as pedidas (nenhuma = todas). */
function base(linhas: Array<Record<string, unknown>>) {
  const permitidas: ColunasDaTabela = new Set(Object.keys(linhas[0]!));
  dialeto.colunasDaTabela.mockResolvedValue(permitidas);
  dialeto.lerTabela.mockImplementation(async (p: PedidoDeLeitura) => {
    const cols = p.colunas.length > 0 ? p.colunas : [...permitidas];
    return { colunas: cols, linhas: linhas.map((l) => Object.fromEntries(cols.map((c) => [c, l[c]]))), limite: p.limite, offset: 0 };
  });
}

// A consulta do 295, na forma: o texto e o link, sem assunto.
const CONSULTA = {
  connection_id: "conn-1",
  schema: "c01",
  tabela: "agente_pagina",
  colunas: ["enfase_id", "texto_para_o_lead", "link_cartao"],
  filtros: [{ coluna: "enfase_id", operador: "eq", valor: "enfase_exemplo" }],
  ordem: { coluna: "plano_id" },
  limite: 5,
};
async function consultar(mudar: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return (await crmQueryExternalData.handler({ ...CONSULTA, ...mudar } as never, ctxFake())) as Record<string, unknown>;
}
const pedidoLido = (): PedidoDeLeitura => dialeto.lerTabela.mock.calls.at(-1)![0];
/** Os trechos vetados da mensagem com os textos afirmáveis do resultado da ferramenta. */
const vetados = (mensagem: string, resultado: unknown) =>
  trechosDeDinheiro(mensagem, [...textosAfirmaveisNoResultado(resultado, COLUNAS)]);

beforeEach(() => {
  vi.mocked(abrirAcesso).mockReset();
  for (const f of Object.values(dialeto)) f.mockReset();
  vi.mocked(abrirAcesso).mockResolvedValue({ ok: true, conexao: CONEXAO, dialeto: dialeto as unknown as Dialeto });
  base([LINHA]);
});

describe("(C01, diagnóstico do 295) a projeção do texto da agente_pagina", () => {
  it("projeção incompleta passa a pedir os dois metadados; filtros, ordem e limite intactos", async () => {
    await consultar();
    expect(pedidoLido()).toEqual({
      schema: "c01",
      tabela: "agente_pagina",
      colunas: ["enfase_id", "texto_para_o_lead", "link_cartao", "assunto", "pode_afirmar"],
      filtros: [{ coluna: "enfase_id", operador: "eq", valor: "enfase_exemplo" }],
      ordem: { coluna: "plano_id", desc: false },
      limite: 5,
      offset: 0,
    });
  });

  it("projeção completa não duplica", async () => {
    await consultar({ colunas: ["pode_afirmar", "texto_para_o_lead", "assunto"] });
    expect(pedidoLido().colunas).toEqual(["pode_afirmar", "texto_para_o_lead", "assunto"]);
  });

  it("projeção ausente ou [] continua sendo todas", async () => {
    await consultar({ colunas: undefined });
    expect(pedidoLido().colunas).toEqual([]);
    await consultar({ colunas: [] });
    expect(pedidoLido().colunas).toEqual([]);
  });

  it("outra tabela, outro schema ou projeção sem o texto ficam intactos", async () => {
    await consultar({ tabela: "agente_fatos" });
    expect(pedidoLido().colunas).toEqual(CONSULTA.colunas);
    dialeto.listarTabelas.mockResolvedValue([{ schema: "public", nome: "agente_pagina", colunas: [] }]);
    dialeto.colunasDaTabela.mockImplementation(async (s: string) => (s === "public" ? new Set(Object.keys(LINHA)) : null));
    await consultar({ schema: "public" });
    expect(pedidoLido()).toMatchObject({ schema: "public", colunas: CONSULTA.colunas });
    base([LINHA]);
    await consultar({ colunas: ["enfase_id", "link_cartao"] });
    expect(pedidoLido().colunas).toEqual(["enfase_id", "link_cartao"]);
  });

  it("metadado que a view não tem não é inventado", async () => {
    const { assunto: _a, ...semAssunto } = LINHA;
    base([semAssunto]);
    const r = await consultar();
    expect(pedidoLido().colunas).toEqual(["enfase_id", "texto_para_o_lead", "link_cartao", "pode_afirmar"]);
    expect((r.linhas as Array<Record<string, unknown>>)[0]).not.toHaveProperty("assunto");
    expect(vetados(PRECO, r).length).toBeGreaterThan(0);
  });
});

describe("(C01, diagnóstico do 295) ferramenta → trava valor_em_dinheiro", () => {
  it("o preço literal da base passa; sem os metadados (o 295) era vetado", async () => {
    const r = await consultar();
    expect(vetados(PRECO, r)).toEqual([]);
    const linhasDo295 = (r.linhas as Array<Record<string, unknown>>).map(({ assunto: _a, pode_afirmar: _p, ...l }) => l);
    expect(vetados(PRECO, { ...r, linhas: linhasDo295 }).length).toBeGreaterThan(0);
  });

  it("valor alterado continua vetado", async () => {
    const r = await consultar();
    // A frase alterada deixa de ser a da base: todo valor dela volta a contar (na forma da M1).
    expect(vetados(PRECO.replace("R$ 49,90", "R$ 39,90"), r)).toEqual(["r$ 3", "em ate 12x"]);
  });

  it("assunto não autorizado, sem assunto ou pode_afirmar falso continua vetado", async () => {
    for (const linha of [{ ...LINHA, assunto: "produto" }, { ...LINHA, assunto: null }, { ...LINHA, pode_afirmar: false }]) {
      base([linha]);
      expect(vetados(PRECO, await consultar()).length, JSON.stringify(linha)).toBeGreaterThan(0);
    }
  });
});
