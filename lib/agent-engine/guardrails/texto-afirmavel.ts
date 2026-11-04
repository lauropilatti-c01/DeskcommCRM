/**
 * (C01, -c01.8) O TEXTO AFIRMÁVEL DA BASE: O NÚMERO QUE A BASE MANDA DIZER PODE SAIR.
 *
 * A regra (CRM-085 da C01, item 4): a trava `valor_em_dinheiro` barrava também o que a
 * própria base manda dizer — o salário do cargo com o valor exato, o cupom de desconto
 * aprovado, a frase de apresentação com "mais de 2 mil" chamados. O preço do curso
 * continua barrado.
 *
 * O que a base manda dizer é a linha de uma consulta à base externa
 * (`crm_query_external_data`) com um texto pronto para o cliente, a marca de que pode
 * ser afirmado e um assunto da lista de PERMITIDOS — por padrão as colunas
 * `texto_para_o_lead`, `pode_afirmar` e `assunto`, e os assuntos de
 * `ASSUNTOS_PADRAO_DO_TEXTO_AFIRMAVEL`, que a organização troca em
 * `settings.travas_de_envio.valor_em_dinheiro.texto_afirmavel`. A lista falha fechada:
 * linha sem assunto, ou com assunto fora dela (um preço marcado como afirmável, por
 * engano), não libera nada. Linha sem as colunas (oferta, link) ou com a marca falsa
 * também não. A linha é reconhecida pela forma, não pelo nome da tabela.
 *
 * O que passa é a FRASE INTEIRA (`trechosAprovados`): a frase da mensagem que é igual a
 * uma frase do texto afirmável, ou o texto afirmável inteiro dentro da mensagem. A
 * comparação ignora maiúsculas, acentos, espaços (inclusive o não separável) e a
 * pontuação do fim da frase; nada mais. Duas palavras em volta do número não bastavam:
 * o salário liberava "O preço do curso é de R$ 7.412,35." (1ª revisão da -c01.8).
 *
 * (3ª revisão da -c01.8) O valor em reais conta pela expressão inteira, na forma única
 * (`valoresNaFormaUnica`): "R$ 5", "R$5,00" e "5 reais" são o mesmo valor; "R$ 5 e 50
 * centavos", "R$ 5 000" e "R$ 5 mil", não. E o texto da base que acaba num número só
 * vale onde a frase da mensagem também acaba ali: "R$ 5" aprovado deixava passar "R$ 5 e
 * 50 centavos" e "R$ 5 000" (o resto do valor vinha depois do espaço).
 *
 * (4ª revisão, -c01.9) A formatação do WhatsApp e o emoji não contam ("*R$ 5*" é "R$ 5";
 * "R$ *997*" e "R$ 💰997" são 997); "BRL 997", "997 BRL" e "997 R$" são valores; o "+"
 * colado é lido ("R$ +997" é 997) e o "-" colado deixa o valor em dúvida ("R$ -997",
 * "-R$ 5", "-5 reais" nunca são iguais a "R$ 5").
 *
 * (C01, CRM-089 D4) A trava semântica de promessa usa a mesma leitura (`trechosAprovados`)
 * para não vetar o texto exato da base, com qualquer assunto (`assuntos: null`) — ver
 * `promessa-e-texto-afirmavel.ts`.
 */
import { linksNoTexto } from './link-permitido';

/** De onde vem o texto afirmável (configurável por organização). */
export interface ColunasDoTextoAfirmavel {
  texto: string;
  podeAfirmar: string;
  assunto: string;
  /**
   * Os assuntos que liberam valor; a linha com outro assunto, ou sem assunto, não libera.
   * (C01, CRM-089 D4) `null` = qualquer assunto, inclusive nenhum: só a trava de promessa
   * lê assim (`promessa-e-texto-afirmavel.ts`); a de dinheiro sempre tem a lista.
   */
  assuntos: readonly string[] | null;
}

/**
 * Os assuntos que liberam valor por padrão: salário, edital e calendário do concurso,
 * apresentação e desconto. Preço, oferta e produto ficam de fora de propósito.
 */
export const ASSUNTOS_PADRAO_DO_TEXTO_AFIRMAVEL: readonly string[] = [
  'salario',
  'edital',
  'calendario',
  'apresentacao',
  'desconto',
];

export const COLUNAS_PADRAO_DO_TEXTO_AFIRMAVEL: Readonly<ColunasDoTextoAfirmavel> = {
  texto: 'texto_para_o_lead',
  podeAfirmar: 'pode_afirmar',
  assunto: 'assunto',
  assuntos: ASSUNTOS_PADRAO_DO_TEXTO_AFIRMAVEL,
};

/**
 * (C01, diagnóstico do 295) A consulta à `agente_pagina` que pede o texto para o cliente traz
 * também a marca de afirmar e o assunto, mesmo se o modelo pediu menos colunas: sem eles a
 * linha não libera nada, e até o preço literal da base saía vetado. Só acrescenta colunas
 * (as da configuração); tabela, filtros, ordem, limite e conexão ficam como vieram. A trava
 * continua decidindo pelo que a base devolveu.
 */
export function completarConsultaDoTextoAfirmavel(
  input: unknown,
  colunas: ColunasDoTextoAfirmavel = COLUNAS_PADRAO_DO_TEXTO_AFIRMAVEL,
): unknown {
  if (!input || typeof input !== 'object') return input;
  const a = input as Record<string, unknown>;
  if (a.tabela !== 'agente_pagina' || (a.schema !== undefined && a.schema !== 'c01')) return input;
  if (!Array.isArray(a.colunas) || !a.colunas.includes(colunas.texto)) return input;
  return { ...a, colunas: [...new Set([...a.colunas, colunas.podeAfirmar, colunas.assunto])] };
}

/**
 * Os textos afirmáveis de um resultado de consulta, em profundidade: a linha é um
 * objeto com a coluna do texto (string), a de afirmar estritamente `true` e o assunto
 * (string) na lista de permitidos. String com JSON dentro (o resultado do MCP chega
 * assim, no `content` de texto) é lida como JSON.
 */
export function textosAfirmaveisNoResultado(
  valor: unknown,
  colunas: ColunasDoTextoAfirmavel = COLUNAS_PADRAO_DO_TEXTO_AFIRMAVEL,
  achados: Set<string> = new Set(),
  profundidade = 0,
): Set<string> {
  if (profundidade > 8 || valor === null || valor === undefined) return achados;
  if (typeof valor === 'string') {
    const aparado = valor.trim();
    if (/^[[{]/.test(aparado)) {
      try {
        textosAfirmaveisNoResultado(JSON.parse(aparado) as unknown, colunas, achados, profundidade + 1);
      } catch {
        // Texto que não é JSON: não é linha.
      }
    }
    return achados;
  }
  if (Array.isArray(valor)) {
    for (const item of valor) textosAfirmaveisNoResultado(item, colunas, achados, profundidade + 1);
    return achados;
  }
  if (typeof valor === 'object') {
    const linha = valor as Record<string, unknown>;
    const texto = linha[colunas.texto];
    const assunto = linha[colunas.assunto];
    if (
      typeof texto === 'string' &&
      texto.trim().length > 0 &&
      linha[colunas.podeAfirmar] === true &&
      (colunas.assuntos === null || (typeof assunto === 'string' && colunas.assuntos.includes(assunto)))
    ) {
      achados.add(texto);
    }
    for (const item of Object.values(linha)) textosAfirmaveisNoResultado(item, colunas, achados, profundidade + 1);
  }
  return achados;
}

/**
 * (3ª revisão) O valor em reais, inteiro, sobre o texto sem acento e com espaço simples:
 * "r$" ou "reais" em volta; milhar com ponto ou espaço (o fino e o não separável já viram
 * espaço no NFKD); centavos com vírgula e dois dígitos; "mil"; e os centavos ditos à
 * parte ("r$ 5 e 50 centavos", "5 reais e 50"). Não começa nem acaba no meio de outro
 * número nem antes de "mil", "milhões", "bi"… — a forma que fica em dúvida ("r$ 5,5",
 * "r$ 5,000", "r$ 5 00") não é reescrita, e o texto cru nunca é igual à forma única.
 *
 * (4ª revisão) A moeda também é "brl", e vem antes ou depois do número ("brl 997", "997
 * brl", "997 r$"). O "+" entre a moeda e o número é lido ("r$ +997" = 997); o sinal colado
 * antes ou depois do valor ("-r$ 5", "-5 reais", "r$ 5-10") e o "-" depois da moeda ("r$
 * -997") deixam o valor cru: a forma em dúvida.
 */
export const SINAL = String.raw`[-+\u2010-\u2015\u2212]`;
const MOEDA = String.raw`(?:r\$|brl)`;
const NUMERO_EM_REAIS = String.raw`(\d{1,3}(?:[. ]\d{3})+(?:,\d{2})?|\d+(?:,\d{2})?)`;
const VALOR_EM_REAIS = new RegExp(
  String.raw`(?<![\w.,]|\d |${SINAL})` +
    String.raw`(?:${MOEDA} ?(?:\+ ?)?${NUMERO_EM_REAIS}( mil\b)?(?: e (\d{1,2}) centavos?\b)?(?: (?:de )?(?:reais|real)\b)?` +
    String.raw`|${NUMERO_EM_REAIS}( mil\b)?(?: (?:de )?(?:reais|real)\b(?: e (\d{1,2})(?: centavos?\b)?)?| ?${MOEDA}))` +
    String.raw`(?!\w|[.,]\d| \d| ?(?:mil|milh\w*|bilh\w*|mi|bi|k)\b|${SINAL})`,
  'g',
);

/** Os centavos de um valor lido por `VALOR_EM_REAIS`. */
function centavosDoValor(numero: string, mil: boolean, centavos: string | undefined): number {
  const [reais = '', fracao = ''] = numero.split(',');
  const valor = (Number(reais.replace(/[. ]/g, '')) * 100 + Number(fracao || '0')) * (mil ? 1000 : 1);
  return valor + Number(centavos ?? '0');
}

/**
 * (3ª revisão) Os valores em reais de `t` (já em `textoSemAcento`), com a posição e o valor
 * em centavos. Também a trava de valor de ferramenta lê a mensagem por aqui.
 */
export function valoresEmReais(t: string): Array<{ ini: number; fim: number; centavos: number }> {
  const achados: Array<{ ini: number; fim: number; centavos: number }> = [];
  VALOR_EM_REAIS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = VALOR_EM_REAIS.exec(t)) !== null) {
    const centavos = centavosDoValor(m[1] ?? m[4] ?? '', (m[2] ?? m[5]) !== undefined, m[3] ?? m[6]);
    achados.push({ ini: m.index, fim: m.index + m[0].length, centavos });
  }
  return achados;
}

/** (3ª revisão) Cada valor em reais do texto na forma única "r$ N,CC" ("r$ 5 mil" → "r$ 5000,00"). */
export function valoresNaFormaUnica(t: string): string {
  let saida = '';
  let i = 0;
  for (const { ini, fim, centavos } of valoresEmReais(t)) {
    saida += `${t.slice(i, ini)}r$ ${Math.floor(centavos / 100)},${String(centavos % 100).padStart(2, '0')}`;
    i = fim;
  }
  return saida + t.slice(i);
}

/**
 * (4ª revisão) A formatação do WhatsApp (negrito, itálico, tachado, monoespaçado) e o
 * emoji, que somem do texto: "*R$ 5*" é "r$ 5", "R$ *997*" e "R$ 💰997" são "r$ 997".
 * Somem sem deixar espaço, para não separar o que estava junto ("R$ 5,*50*" é "r$ 5,50").
 */
const FORMATACAO_E_EMOJI = /[*_~`\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0e\ufe0f\u20e3]/gu;

/** (C01, item 32b) Emoji seguido de espaço: na leitura `emojisParaConferir`, fecha a frase. */
const EMOJI_E_ESPACO = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍︎️⃣]+\s+/gu;

/**
 * O texto sem links, sem acento, sem formatação e emoji, minúsculo e com espaço simples.
 * `quebraDeParagrafo`: o que fica no lugar de um espaço com linha em branco (padrão: espaço).
 * `emojiFechaFrase`: o emoji seguido de espaço conta como linha em branco.
 */
export function textoSemAcento(texto: string, quebraDeParagrafo = ' ', emojiFechaFrase = false): string {
  let t = texto;
  for (const link of linksNoTexto(texto)) t = t.split(link).join(' ');
  if (emojiFechaFrase) t = t.replace(EMOJI_E_ESPACO, '\n\n');
  return t
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(FORMATACAO_E_EMOJI, '')
    .toLowerCase()
    .replace(/\s+/g, (s) => (/\n[^\S\n]*\n/.test(s) ? quebraDeParagrafo : ' '));
}

/** O texto como as travas de valor o leem: `textoSemAcento`, com os valores na forma única. */
export function textoParaConferir(texto: string): string {
  return valoresNaFormaUnica(textoSemAcento(texto));
}

/**
 * (C01, mapa de casos de 03/11) `textoParaConferir` com a linha em branco como "\n", que
 * fecha frase em `frasesDoTexto`: "lá 😅" no fim do parágrafo deixa de colar na frase do
 * parágrafo seguinte. Só para `trechosAprovados`; as travas continuam lendo o outro.
 */
export function paragrafosParaConferir(texto: string): string {
  return valoresNaFormaUnica(textoSemAcento(texto, '\n'));
}

/**
 * (C01, item 32b) `paragrafosParaConferir` em que o emoji seguido de espaço também fecha a
 * frase: "lá 😅 O acesso…" no mesmo parágrafo. Mais uma leitura de `trechosAprovados`.
 */
export function emojisParaConferir(texto: string): string {
  return valoresNaFormaUnica(textoSemAcento(texto, '\n', true));
}

/** A frase para comparar: sem os espaços das pontas e sem a pontuação do fim. */
export function fraseParaComparar(frase: string): string {
  return frase.trim().replace(/[\s.!?;:,]+$/, '');
}

/**
 * As frases de `t` (já em `textoParaConferir`), em posições: o fim é `.`, `!` ou `?` antes de
 * espaço, quebra ou do fim, ou a linha em branco (C01: "lá 😅" no fim do parágrafo fecha a frase).
 */
export function frasesDoTexto(t: string): Array<[number, number]> {
  const frases: Array<[number, number]> = [];
  const fim = /[.!?]*\n|[.!?]+(?= |$)/g;
  let ini = 0;
  let f: RegExpExecArray | null;
  while ((f = fim.exec(t)) !== null) {
    const ate = f.index + f[0].length;
    frases.push([ini, ate]);
    ini = ate;
  }
  if (ini < t.length) frases.push([ini, t.length]);
  return frases.filter(([a, b]) => t.slice(a, b).trim().length > 0);
}

// O limite de palavra que também não corta número: "r$ 5" não acaba em "r$ 5,50" nem em
// "r$ 5.999" (2ª revisão da -c01.8). (3ª revisão) O espaço também separa milhar ("5 000"),
// e o texto da base que acaba num número só para na pontuação ou no fim: depois do espaço
// pode vir o resto do valor ("r$ 5 e 50 centavos", "r$ 5 e meio", "r$ 5 milhoes").
const LETRA_OU_NUMERO = /[a-z0-9]/;
const SEPARADOR_DE_NUMERO = /[., ]/;
const PONTUACAO_DEPOIS_DO_NUMERO = /[.!?;:,)]/;
// (4ª revisão) Nem começa logo depois de um sinal: "-r$ 5,00" não é "r$ 5,00".
const SINAL_ANTES = new RegExp(SINAL);
function limiteAntes(t: string, i: number): boolean {
  if (i === 0) return true;
  if (LETRA_OU_NUMERO.test(t[i - 1]!) || SINAL_ANTES.test(t[i - 1]!)) return false;
  return !(SEPARADOR_DE_NUMERO.test(t[i - 1]!) && /\d/.test(t[i - 2] ?? '') && /\d/.test(t[i] ?? ''));
}
function limiteDepois(t: string, fim: number): boolean {
  if (fim >= t.length) return true;
  if (LETRA_OU_NUMERO.test(t[fim]!)) return false;
  if (/\d/.test(t[fim - 1] ?? '') && !PONTUACAO_DEPOIS_DO_NUMERO.test(t[fim]!)) return false;
  return !(SEPARADOR_DE_NUMERO.test(t[fim]!) && /\d/.test(t[fim - 1] ?? '') && /\d/.test(t[fim + 1] ?? ''));
}

/**
 * Os pedaços de `t` (já em `textoParaConferir`) que vieram da base: a frase igual a uma
 * frase de um texto afirmável, ou o texto afirmável inteiro (entre limites de palavra).
 * Devolve as posições em `t`; quem chama ignora o valor que cai inteiro dentro de um
 * deles e confere todo o resto do texto original, com o contexto inteiro.
 */
export function trechosAprovados(
  t: string,
  afirmaveis: Iterable<string>,
  body?: string,
): Array<[number, number]> {
  const lista = [...afirmaveis];
  const aprovados = trechosIguais(t, lista.map(textoParaConferir));
  // (C01, itens 32 e 32b) Com o `body` de que `t` saiu, as leituras em que a linha em branco
  // (e, na segunda, também o emoji seguido de espaço) fecha frase SOMAM à de antes, nas
  // mesmas posições: só valem se forem `t` com "\n" no lugar de alguns espaços. O que já
  // passava continua passando.
  for (const ler of body === undefined ? [] : [paragrafosParaConferir, emojisParaConferir]) {
    const outra = ler(body!);
    if (outra !== t && outra.replace(/\n/g, ' ') === t) aprovados.push(...trechosIguais(outra, lista.map(ler)));
  }
  // A frase igual e o texto inteiro podem ser o mesmo pedaço: um só, sem sobreposição.
  aprovados.sort((x, y) => x[0] - y[0]);
  const juntos: Array<[number, number]> = [];
  for (const [ini, fim] of aprovados) {
    const ultimo = juntos[juntos.length - 1];
    if (ultimo !== undefined && ini <= ultimo[1]) ultimo[1] = Math.max(ultimo[1], fim);
    else juntos.push([ini, fim]);
  }
  return juntos;
}

/** Os pedaços de `t` iguais a uma frase de uma base, ou a uma base inteira (bases já em `textoParaConferir`). */
function trechosIguais(t: string, bases: readonly string[]): Array<[number, number]> {
  const aprovados: Array<[number, number]> = [];
  const frasesDaBase = new Set<string>();
  const inteiros: string[] = [];
  for (const a of bases) {
    for (const [ini, fim] of frasesDoTexto(a)) {
      const frase = fraseParaComparar(a.slice(ini, fim));
      if (frase.length > 0) frasesDaBase.add(frase);
    }
    const inteiro = fraseParaComparar(a);
    if (inteiro.length > 0) inteiros.push(inteiro);
  }
  if (frasesDaBase.size === 0) return aprovados;
  for (const [ini, fim] of frasesDoTexto(t)) {
    if (frasesDaBase.has(fraseParaComparar(t.slice(ini, fim)))) aprovados.push([ini, fim]);
  }
  for (const inteiro of inteiros) {
    for (let i = t.indexOf(inteiro); i !== -1; i = t.indexOf(inteiro, i + 1)) {
      const fim = i + inteiro.length;
      if (!limiteAntes(t, i) || !limiteDepois(t, fim)) continue;
      aprovados.push([i, fim]);
    }
  }
  return aprovados;
}
