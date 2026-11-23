import { describe, expect, it } from "vitest";

import { aguardaNossaResposta, etiquetasDoCartao } from "./c01-aguardando-resposta";

const base = { comAutomatico: false, encerrada: false };

describe("aguardaNossaResposta", () => {
  it("cliente escreveu depois da nossa última saída: aguarda", () => {
    expect(
      aguardaNossaResposta({ ...base, last_inbound_at: "2026-11-23T17:05:00Z", last_outbound_at: "2026-11-23T17:00:00Z" }),
    ).toBe(true);
  });

  it("respondemos depois do cliente: não aguarda", () => {
    expect(
      aguardaNossaResposta({ ...base, last_inbound_at: "2026-11-23T17:00:00Z", last_outbound_at: "2026-11-23T17:05:00Z" }),
    ).toBe(false);
  });

  it("nunca saiu nada para o cliente: aguarda", () => {
    expect(aguardaNossaResposta({ ...base, last_inbound_at: "2026-11-23T17:00:00Z", last_outbound_at: null })).toBe(true);
  });

  it("cliente nunca escreveu: não aguarda", () => {
    expect(aguardaNossaResposta({ ...base, last_inbound_at: null, last_outbound_at: null })).toBe(false);
  });

  it("com o automático ou encerrada: não aguarda", () => {
    const escreveu = { last_inbound_at: "2026-11-23T17:05:00Z", last_outbound_at: "2026-11-23T17:00:00Z" };
    expect(aguardaNossaResposta({ ...escreveu, comAutomatico: true, encerrada: false })).toBe(false);
    expect(aguardaNossaResposta({ ...escreveu, comAutomatico: false, encerrada: true })).toBe(false);
  });
});

describe("etiquetasDoCartao", () => {
  it("junta contato e conversa sem repetir, aluno primeiro", () => {
    expect(etiquetasDoCartao(["petrobras", "formulario"], ["aluno", "petrobras"])).toEqual([
      "aluno",
      "petrobras",
      "formulario",
    ]);
  });

  it("sem aluno, a ordem do contato fica como era", () => {
    expect(etiquetasDoCartao(["b", "a"], null)).toEqual(["b", "a"]);
  });

  it("nada dos dois lados: lista vazia", () => {
    expect(etiquetasDoCartao(undefined, [])).toEqual([]);
  });
});
