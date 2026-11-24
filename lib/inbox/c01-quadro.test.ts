/**
 * C01 — regra de coluna do quadro da Inbox (`lib/inbox/c01-quadro.ts`). Dados fictícios.
 */
import { describe, expect, it } from "vitest";

import { conversaDeExemplo } from "@/components/inbox/__fixtures__/conversa";

import {
  COLUNAS_DO_QUADRO,
  ROTULO_DA_COLUNA,
  colunaDoQuadro,
  montarQuadro,
  proximoRetorno,
  sinaisDaConversa,
  type SinaisDoCartao,
} from "./c01-quadro";

// 24/11/2026, 11h de Brasília.
const AGORA = new Date("2026-11-24T14:00:00.000Z");

const base: SinaisDoCartao = {
  aguarda: false,
  pedidos: 0,
  etiquetas: [],
  etapa: "Em negociação",
  fechado: false,
  etiquetas_do_negocio: [],
  retornos: [],
  acompanhamento: false,
  acompanhamento_de_pagamento: false,
};
const coluna = (s: Partial<SinaisDoCartao>, agora = AGORA) => colunaDoQuadro({ ...base, ...s }, agora);
// Conversa da lista já respondida pela dona: o alerta só acende quando o teste quer.
const conv = (id: string, c01: Partial<SinaisDoCartao> | null, extra: object = {}) => ({
  ...conversaDeExemplo.conversation,
  id,
  assigned_to_user_id: "u1",
  respostas: [{ sent_at: "2026-11-24T13:00:00.000Z" }],
  last_inbound_at: "2026-11-24T12:00:00.000Z",
  ...(c01 ? { c01_quadro: { ...base, ...c01 } } : {}),
  ...extra,
});

describe("colunas do quadro", () => {
  it("as sete colunas pedidas, na ordem da equipe, e Sem etapa no fim", () => {
    expect(COLUNAS_DO_QUADRO.map((c) => ROTULO_DA_COLUNA[c])).toEqual([
      "Alerta", "Abordagem", "Apresentação", "Negociação", "Aguardando Pagamento", "Follow-up", "Agendado", "Sem etapa",
    ]);
  });

  it.each([
    ["Novo", "abordagem"],
    ["Primeiro contato", "abordagem"],
    ["Em qualificação", "apresentacao"],
    ["Qualificado", "apresentacao"],
    ["Em negociação", "negociacao"],
    ["Etapa que não está no mapa", "sem_etapa"],
    [null, "sem_etapa"],
  ])("etapa %s → %s", (etapa, esperada) => {
    expect(coluna({ etapa })).toBe(esperada);
  });

  it("Ganho e Perdido ficam fora do quadro", () => {
    expect(coluna({ etapa: "Ganho", fechado: true })).toBeNull();
    expect(coluna({ etapa: "Perdido", fechado: true, retornos: ["2026-11-30"] })).toBeNull();
  });

  it("Alerta vem primeiro: cliente esperando resposta ou pedido da IA, em qualquer etapa", () => {
    expect(coluna({ aguarda: true, retornos: ["2026-11-26T13:00:00.000Z"], acompanhamento: true })).toBe("alerta");
    expect(coluna({ pedidos: 1 })).toBe("alerta");
    expect(coluna({ aguarda: true, etapa: "Ganho", fechado: true })).toBe("alerta");
  });
});

describe("os casos da Pri", () => {
  it("pediu para fechar em OUTRO dia: Agendado, e a etapa de fundo continua Em negociação", () => {
    const q = montarQuadro(
      [conv("a", { retornos: ["2026-11-25T13:00:00.000Z"] })],
      AGORA,
    );
    expect(q.colunas.agendado).toHaveLength(1);
    expect(q.colunas.agendado[0]).toMatchObject({ etapa: "Em negociação", retorno: { dia: "2026-11-25", hora: "10:00", hoje: false } });
  });

  it("\"mais tarde no MESMO dia\": fica em Negociação, com o horário no cartão", () => {
    const q = montarQuadro(
      [conv("a", { retornos: ["2026-11-24T20:10:00.000Z"] })],
      AGORA,
    );
    expect(q.colunas.negociacao[0]?.retorno).toEqual({ dia: "2026-11-24", hora: "17:10", hoje: true });
    expect(q.colunas.agendado).toHaveLength(0);
  });

  it("o dia é o civil de Brasília, não o de Greenwich", () => {
    const noite = new Date("2026-11-25T02:30:00.000Z"); // 24/11, 23h30 em Brasília
    expect(coluna({ retornos: ["2026-11-25T01:00:00.000Z"] }, noite)).toBe("negociacao"); // 24/11 22h
    expect(coluna({ retornos: ["2026-11-25T03:30:00.000Z"] }, noite)).toBe("agendado"); // 25/11 0h30
  });

  it("retorno combinado só com o dia também agenda; o de ontem não conta; valor que não é data é ignorado", () => {
    expect(coluna({ retornos: ["2026-11-26"] })).toBe("agendado");
    expect(proximoRetorno(["2026-11-26"], AGORA)).toEqual({ dia: "2026-11-26", hora: null, hoje: false });
    expect(coluna({ retornos: ["2026-11-23T18:00:00.000Z"] })).toBe("negociacao");
    expect(coluna({ retornos: ["semana que vem"] })).toBe("negociacao");
  });

  it("entre vários retornos vale o mais próximo: hoje mais tarde ganha de amanhã", () => {
    expect(proximoRetorno(["2026-11-25T13:00:00.000Z", "2026-11-24T20:10:00.000Z"], AGORA)?.hoje).toBe(true);
    expect(coluna({ retornos: ["2026-11-25T13:00:00.000Z", "2026-11-24T20:10:00.000Z"] })).toBe("negociacao");
  });
});

describe("Aguardando Pagamento e Follow-up", () => {
  it("só com marca explícita: etiqueta no contato, na conversa ou no negócio, ou acompanhamento de pagamento", () => {
    expect(coluna({ etiquetas: ["aguardando-pagamento"] })).toBe("aguardando_pagamento");
    expect(coluna({ etiquetas_do_negocio: ["aguardando-pagamento"] })).toBe("aguardando_pagamento");
    expect(coluna({ acompanhamento_de_pagamento: true })).toBe("aguardando_pagamento");
  });

  it("enviar o link não comprova nada: sem marca, fica na etapa", () => {
    expect(coluna({ etiquetas: ["link-enviado"] })).toBe("negociacao");
  });

  it("acompanhamento ativo vai para Follow-up; Agendado e a marca de pagamento vêm antes", () => {
    expect(coluna({ acompanhamento: true })).toBe("follow_up");
    expect(coluna({ acompanhamento: true, retornos: ["2026-11-27"] })).toBe("agendado");
    expect(coluna({ acompanhamento: true, etiquetas: ["aguardando-pagamento"] })).toBe("aguardando_pagamento");
  });
});

describe("montarQuadro", () => {

  it("conversa repetida no encontro de duas páginas conta uma vez; cada uma fica numa coluna só", () => {
    const pagina1 = [conv("a", { etapa: "Novo" }), conv("b", { etapa: "Ganho", fechado: true })];
    const pagina2 = [conv("b", { etapa: "Ganho", fechado: true }), conv("c", null), conv("d", { acompanhamento: true })];
    const q = montarQuadro([...pagina1, ...pagina2], AGORA);
    expect(q.total).toBe(4);
    expect(q.fora).toBe(1);
    const ids = Object.values(q.colunas).flat().map((c) => c.conversa.id);
    expect(ids.sort()).toEqual(["a", "c", "d"]);
    expect(q.colunas.abordagem.map((c) => c.conversa.id)).toEqual(["a"]);
    expect(q.colunas.sem_etapa.map((c) => c.conversa.id)).toEqual(["c"]);
    expect(q.colunas.follow_up.map((c) => c.conversa.id)).toEqual(["d"]);
  });

  it("o quadro só tem as conversas que a lista entregou", () => {
    const q = montarQuadro([conv("visivel", { etapa: "Novo" })], AGORA);
    expect(Object.values(q.colunas).flat().map((c) => c.conversa.id)).toEqual(["visivel"]);
  });

  it("o alerta segue a regra do cartão da lista: cliente escreveu depois da última resposta humana", () => {
    const esperando = conv("e", { etapa: "Em negociação" }, { last_inbound_at: "2026-11-24T13:30:00.000Z" });
    expect(sinaisDaConversa(esperando).aguarda).toBe(true);
    expect(montarQuadro([esperando], AGORA).colunas.alerta[0]?.etapa).toBe("Em negociação");
    // Sem dona e com o automático ligado, a IA responde: não acende.
    const comIA = { ...esperando, assigned_to_user_id: null, comando_da_conversa: "automatico" };
    expect(sinaisDaConversa(comIA, true).aguarda).toBe(false);
  });
});
