/**
 * (C01, mapa de casos de 03/11, item do preço) A FRASE DA BASE QUE ACABA NO FIM DO PARÁGRAFO.
 *
 * A trava `valor_em_dinheiro` trocava espaços e quebras por um espaço antes de partir as
 * frases, e só fechava frase em `.`, `!` ou `?`. A frase da base que termina em emoji
 * ("…lá 😅") colava na frase do parágrafo seguinte da mensagem e deixava de ser igual à da
 * base: o valor dela era barrado (78 de 78 linhas de uma variante, na produção).
 * Agora a linha em branco também fecha frase, e a leitura de antes continua valendo.
 * Textos fictícios.
 */
import { describe, expect, it } from "vitest";

import { trechosDeDinheiro } from "@/lib/agent-engine/guardrails/valor-em-dinheiro";

const PRECO = "As parcelas começam em R$ 99,90 no cartão.";
const DIA = (valor: string) =>
  `Pra você ter uma ideia... a estimativa equivale a cerca de R$ ${valor} por dia...a parcela é menos que um dia de trabalho lá 😅`;
const BASE = `${PRECO}\n\n${DIA("466")}`;
const SEGUINTE = "O acesso vale até você passar.";

describe("(C01) frase da base terminada em emoji, seguida de outro parágrafo", () => {
  it("passa quando o texto da frase é igual ao da base", () => {
    expect(trechosDeDinheiro(`${DIA("466")}\n\n${SEGUINTE}`, [BASE])).toEqual([]);
    expect(trechosDeDinheiro(`${PRECO}\n\n${DIA("466")}\n\n${SEGUINTE}`, [BASE])).toEqual([]);
    // Linha em branco com espaços e o link no meio (o link sai do texto antes).
    expect(trechosDeDinheiro(`${DIA("466")}\n \nhttps://exemplo.com/pagina\n\n${SEGUINTE}`, [BASE])).toEqual([]);
  });

  it("o mesmo texto com outro valor em R$ continua barrado", () => {
    expect(trechosDeDinheiro(`${DIA("476")}\n\n${SEGUINTE}`, [BASE])).not.toEqual([]);
    expect(trechosDeDinheiro(`${PRECO.replace("99,90", "89,90")}\n\n${DIA("466")}\n\n${SEGUINTE}`, [BASE])).not.toEqual(
      [],
    );
  });

  it("uma quebra simples de linha não fecha frase (só a linha em branco)", () => {
    // Frase sem pontuação e sem emoji no fim: só a linha em branco a fecha.
    const semEmoji = `${PRECO}\n\nA estimativa equivale a cerca de R$ 466 por dia`;
    expect(trechosDeDinheiro(`A estimativa equivale a cerca de R$ 466 por dia\n${SEGUINTE}`, [semEmoji])).not.toEqual([]);
    expect(trechosDeDinheiro(`A estimativa equivale a cerca de R$ 466 por dia\n\n${SEGUINTE}`, [semEmoji])).toEqual([]);
  });

  it("(32b) emoji seguido de nova frase no mesmo parágrafo também fecha a frase da base", () => {
    expect(trechosDeDinheiro(`${DIA("466")} ${SEGUINTE}`, [BASE])).toEqual([]);
    expect(trechosDeDinheiro(`${PRECO}\n\n${DIA("466")} ${SEGUINTE}\n\nhttps://exemplo.com/pagina`, [BASE])).toEqual([]);
  });

  it("(32b) negativos: outro R$, sem base no turno, valor inventado logo depois do emoji", () => {
    expect(trechosDeDinheiro(`${DIA("476")} ${SEGUINTE}`, [BASE])).not.toEqual([]);
    expect(trechosDeDinheiro(`${DIA("466")} ${SEGUINTE}`, ["Outro texto qualquer da base."])).not.toEqual([]);
    expect(trechosDeDinheiro(`${DIA("466")} Hoje sai por R$ 50 à vista.`, [BASE])).not.toEqual([]);
    // Emoji colado na palavra seguinte, sem espaço, não fecha frase.
    expect(trechosDeDinheiro(`${DIA("466")}O acesso vale até você passar.`, [BASE])).not.toEqual([]);
  });

  it("o que já passava continua passando: a mensagem num parágrafo só, igual à base", () => {
    expect(trechosDeDinheiro(`${PRECO} ${DIA("466")}`, [BASE])).toEqual([]);
    expect(trechosDeDinheiro(`${PRECO}\n\n${DIA("466")}`, [`${PRECO} ${DIA("466")}`])).toEqual([]);
  });
});
