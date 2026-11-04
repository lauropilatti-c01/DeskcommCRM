/**
 * (C01, diagnóstico do 295) A CONSULTA À `agente_pagina` QUE PEDE O TEXTO PARA O CLIENTE TRAZ O ASSUNTO.
 *
 * No 295 o modelo pediu as colunas da `agente_pagina` sem `assunto`: a linha do preço aprovado
 * deixou de ser texto afirmável e até a mensagem de preço literal da base saiu com três trechos
 * vetados pela `valor_em_dinheiro`. A consulta passa a trazer `assunto` e `pode_afirmar` quando
 * pede o texto; a trava não muda. A base é simulada pela projeção das colunas pedidas, como o
 * select faz. Nomes e valores são fictícios (regra do C01.md).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ASSUNTOS_PADRAO_DO_TEXTO_AFIRMAVEL,
  COLUNAS_PADRAO_DO_TEXTO_AFIRMAVEL,
  completarConsultaDoTextoAfirmavel,
  textosAfirmaveisNoResultado,
} from '@/lib/agent-engine/guardrails/texto-afirmavel';
import { trechosDeDinheiro } from '@/lib/agent-engine/guardrails/valor-em-dinheiro';

// A lista da organização, com o preço aprovado (a do laboratório).
const COLUNAS = { ...COLUNAS_PADRAO_DO_TEXTO_AFIRMAVEL, assuntos: [...ASSUNTOS_PADRAO_DO_TEXTO_AFIRMAVEL, 'preco_aprovado'] };
const PRECO =
  'Dá pra parcelar em até 12x no cartão, com parcelas a partir de R$ 49,90.\n\n' +
  'Pra você ter uma ideia, isso dá cerca de R$ 2 por dia.';
const LINHA = {
  enfase_id: 'enfase_exemplo',
  plano_id: 'plano_exemplo',
  assunto: 'preco_aprovado',
  pode_afirmar: true,
  texto_para_o_lead: PRECO,
  link_cartao: 'https://lp.exemplo.com.br/plano?nivel=tecnico',
};
// A consulta do 295, na forma: o texto e o link, sem assunto nem marca de afirmar.
const PEDIDO = {
  tabela: 'agente_pagina',
  schema: 'c01',
  colunas: ['enfase_id', 'texto_para_o_lead', 'link_cartao'],
  filtros: [{ coluna: 'enfase_id', operador: 'eq', valor: 'enfase_exemplo' }],
  limite: 5,
};

/** O que a base devolve ao `crm_query_external_data`: só as colunas pedidas (sem `colunas`, todas). */
function base(pedido: unknown, linhas: Array<Record<string, unknown>>) {
  const colunas = (pedido as { colunas?: string[] }).colunas;
  const projetadas = linhas.map((l) => (colunas ? Object.fromEntries(colunas.filter((c) => c in l).map((c) => [c, l[c]])) : l));
  const r = { schema: 'c01', tabela: 'agente_pagina', colunas: colunas ?? Object.keys(linhas[0] ?? {}), linhas: projetadas };
  return { content: [{ type: 'text', text: JSON.stringify(r) }], structuredContent: r };
}
/** Os trechos vetados da mensagem depois da consulta (com ou sem o completar). */
function vetados(mensagem: string, pedido: unknown, linhas: Array<Record<string, unknown>> = [LINHA]): string[] {
  return trechosDeDinheiro(mensagem, [...textosAfirmaveisNoResultado(base(pedido, linhas), COLUNAS)]);
}
const completar = (p: unknown) => completarConsultaDoTextoAfirmavel(p, COLUNAS);

describe('(C01, diagnóstico do 295) a consulta à agente_pagina traz assunto e marca de afirmar', () => {
  it('sem o completar, o preço literal é vetado (o 295); com ele, passa', () => {
    expect(vetados(PRECO, PEDIDO).length).toBeGreaterThan(0);
    expect(vetados(PRECO, completar(PEDIDO))).toEqual([]);
  });

  it('só acrescenta as duas colunas: tabela, filtros, limite e o resto ficam como vieram', () => {
    expect(completar(PEDIDO)).toEqual({ ...PEDIDO, colunas: [...PEDIDO.colunas, 'pode_afirmar', 'assunto'] });
    expect(PEDIDO.colunas).toEqual(['enfase_id', 'texto_para_o_lead', 'link_cartao']);
    const jaTem = { ...PEDIDO, colunas: ['assunto', 'texto_para_o_lead', 'pode_afirmar'] };
    expect(completar(jaTem)).toEqual(jaTem);
  });

  it('preço alterado continua vetado', () => {
    const alterado = PRECO.replace('R$ 49,90', 'R$ 39,90');
    // A frase alterada deixa de ser a da base: todo valor dela volta a contar (na forma da M1).
    expect(vetados(alterado, completar(PEDIDO))).toEqual(['r$ 3', 'em ate 12x']);
  });

  it('marca de afirmar falsa ou assunto fora da lista não libera', () => {
    expect(vetados(PRECO, completar(PEDIDO), [{ ...LINHA, pode_afirmar: false }]).length).toBeGreaterThan(0);
    expect(vetados(PRECO, completar(PEDIDO), [{ ...LINHA, assunto: 'produto' }]).length).toBeGreaterThan(0);
    expect(vetados(PRECO, completar(PEDIDO), [{ ...LINHA, assunto: null }]).length).toBeGreaterThan(0);
  });

  it('outras views, outro schema, consulta sem o texto ou sem lista de colunas ficam intactas', () => {
    for (const intacta of [
      { ...PEDIDO, tabela: 'agente_fatos' },
      { ...PEDIDO, tabela: 'agente_links' },
      { ...PEDIDO, schema: 'public' },
      { ...PEDIDO, colunas: ['enfase_id', 'link_cartao'] },
      { tabela: 'agente_pagina', schema: 'c01' },
    ])
      expect(completar(intacta)).toBe(intacta);
    expect(completar(null)).toBeNull();
  });

  it('as colunas vêm da configuração da organização', () => {
    const outras = { ...COLUNAS, texto: 'frase', podeAfirmar: 'afirmar', assunto: 'tema' };
    const pedido = { tabela: 'agente_pagina', colunas: ['frase'] };
    expect(completarConsultaDoTextoAfirmavel(pedido, outras)).toEqual({ ...pedido, colunas: ['frase', 'afirmar', 'tema'] });
  });

  it('o turno completa a consulta com as colunas da trava antes de executar', () => {
    const turno = readFileSync('lib/agent-engine/agent/inbound-turn.ts', 'utf8');
    expect(turno).toMatch(
      /args\[0\] = completarConsultaDoTextoAfirmavel\(args\[0\], travasDaOrg\.travas\.colunasDoTextoAfirmavel\)[^\n]*\n\s*const resultado = await executeOriginal/,
    );
  });
});
