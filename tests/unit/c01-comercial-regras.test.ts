/**
 * (C01) Catálogo das atendentes: a regra da retomada em TypeScript é a MESMA de `lab/disparo/retomada.py`
 * (arquivo de casos gerado pela função em Python, `tests/fixtures/c01-retomada-casos.json`), e o grupo da
 * retomada não esconde proteção nem quem escreveu por último (os dois bloqueantes da revisão de 08/11).
 */
import { describe, expect, it } from "vitest";

import casos from "../fixtures/c01-retomada-casos.json";
import {
  FONTES_DAS_EXPRESSOES,
  avaliarRetomada,
  classificarRetomada,
  compararFila,
  comoNoPython,
  haQuanto,
  motivoDaFila,
  protecoesDaRetomada,
  proximaRodada,
  type ConversaDaRetomada,
} from "@/lib/comercial-operacoes/regras";

type Caso = {
  nome: string;
  agora: string;
  modelo_24h: Record<string, string>;
  c: ConversaDaRetomada;
  esperado: [string | null, string];
};
const LISTA = (casos as unknown as { casos: Caso[] }).casos;
const REGEX = (casos as unknown as { regex: Record<string, string> }).regex;
const caso = (nome: string): Caso => {
  const achado = LISTA.find((x) => x.nome === nome);
  if (!achado) throw new Error(`caso ${nome} ausente do arquivo comum`);
  return achado;
};

describe("avaliarRetomada = avaliar de retomada.py", () => {
  it("o arquivo comum tem os casos (controle: não passa vazio)", () => {
    expect(LISTA.length).toBeGreaterThanOrEqual(40);
  });

  it.each(LISTA.map((x) => [x.nome, x] as const))("%s", (_nome, x) => {
    expect(avaliarRetomada(x.c, new Date(x.agora), x.modelo_24h)).toEqual(x.esperado);
  });

  it("as expressões são as mesmas de lá, letra por letra", () => {
    for (const [nome, fonte] of Object.entries(FONTES_DAS_EXPRESSOES)) {
      expect(fonte, nome).toBe(REGEX[nome]);
    }
  });

  it("\\b e \\w valem para letra acentuada, como no Python", () => {
    expect(comoNoPython(String.raw`\b(de|[àa]) noite\b`, "i").test("falar à noite")).toBe(true);
    expect(comoNoPython(String.raw`\b(de|[àa]) noite\b`, "i").test("fazê-lo ànoite")).toBe(false);
    expect(comoNoPython(String.raw`envi\w*$`, "i").test("não me enviá")).toBe(true);
  });
});

describe("classificarRetomada — o grupo não sai do primeiro motivo", () => {
  it("última do lead vai para responder primeiro, mesmo com a janela fechando (bloqueante 1)", () => {
    const x = caso("ultima_do_lead_janela_fechando");
    expect(avaliarRetomada(x.c, new Date(x.agora), x.modelo_24h)[1]).toBe("janela_fechando");
    const r = classificarRetomada(x.c, new Date(x.agora), x.modelo_24h);
    expect(r.grupo).toBe("responder_primeiro");
    expect(r.urgente).toBe(true);
  });

  it("acompanhamento protege mesmo atrás de ultima_da_equipe e t2_suspenso (bloqueante 2)", () => {
    for (const nome of ["ultima_da_equipe_com_acompanhamento", "t2_suspenso_com_acompanhamento"]) {
      const x = caso(nome);
      const r = classificarRetomada(x.c, new Date(x.agora), x.modelo_24h);
      expect(r.grupo, nome).toBe("protegida");
      expect(r.protecoes, nome).toContain("acompanhamento");
      expect(r.motivo_da_automatica, nome).not.toBe("acompanhamento");
    }
  });

  it("lista TODAS as proteções, não só a primeira", () => {
    const x = caso("ok");
    const c = { ...x.c, acompanhamento: true, caso: true, fila: true };
    expect(protecoesDaRetomada(c, new Date(x.agora))).toEqual([
      "acompanhamento",
      "caso_com_equipe",
      "turno_na_fila",
    ]);
  });

  it("retorno agendado pelo agente protege, mesmo sem campo no negócio", () => {
    const x = caso("ok");
    const r = classificarRetomada(x.c, new Date(x.agora), {}, { retorno_agendado_em: "2026-10-30T20:00:00Z" });
    expect(r.grupo).toBe("protegida");
    expect(r.protecoes).toEqual(["retorno_agendado"]);
  });

  it("ok com a janela aberta na próxima rodada: a automática cuida", () => {
    // 10h em Brasília, última do lead há 5 h: a janela vai até 05h de amanhã; a rodada das 16h alcança.
    const x = caso("ok");
    expect(classificarRetomada(x.c, new Date(x.agora), x.modelo_24h).grupo).toBe("automatica_cuida");
  });

  it("ok com a janela fechando antes da próxima rodada: para avaliar", () => {
    const x = caso("ok");
    const agora = new Date("2026-10-30T19:30:00Z"); // 16h30: próxima rodada amanhã 10h
    const c = { ...x.c, ultima_lead: "2026-10-30T02:00:00Z", ultima_em: "2026-10-30T02:05:00Z" };
    expect(avaliarRetomada(c, agora)[1]).toBe("ok");
    expect(classificarRetomada(c, agora).grupo).toBe("para_avaliar");
  });

  it("T1 já recebido e sem resposta (T2 suspenso): para avaliar", () => {
    const x = caso("t2_suspenso");
    expect(classificarRetomada(x.c, new Date(x.agora), x.modelo_24h).grupo).toBe("para_avaliar");
  });

  it("promessa no último texto nosso protege, mesmo com mensagem do sistema depois (revisão A1)", () => {
    const x = caso("ok");
    const c = { ...x.c, sent_via: "system", texto: "Aviso automático", texto_marina: "Aviso automático", texto_ia: "Vou verificar com a equipe e te retorno" };
    const r = classificarRetomada(c, new Date(x.agora), x.modelo_24h);
    expect(r.grupo).toBe("protegida");
    expect(r.protecoes).toContain("promessa_de_retorno");
  });

  it("recusa do lead protege", () => {
    const x = caso("lead_pediu_saida");
    const r = classificarRetomada(x.c, new Date(x.agora), x.modelo_24h);
    expect(r.grupo).toBe("protegida");
    expect(r.protecoes).toContain("lead_recusou");
  });
});

describe("proximaRodada", () => {
  it("10h e 16h de Brasília", () => {
    expect(proximaRodada(new Date("2026-11-08T12:00:00Z")).toISOString()).toBe("2026-11-08T13:00:00.000Z");
    expect(proximaRodada(new Date("2026-11-08T13:00:00Z")).toISOString()).toBe("2026-11-08T19:00:00.000Z");
    expect(proximaRodada(new Date("2026-11-08T22:00:00Z")).toISOString()).toBe("2026-11-09T13:00:00.000Z");
    // 23h30 de Brasília já é outro dia em UTC
    expect(proximaRodada(new Date("2026-11-09T02:30:00Z")).toISOString()).toBe("2026-11-09T13:00:00.000Z");
  });
});

describe("fila", () => {
  const agora = new Date("2026-11-08T15:00:00Z");
  it("janela fechando vem antes de tudo; depois retorno, caso e espera", () => {
    const base = { esperando: true, janela_fecha_em: "2026-11-09T12:00:00Z", caso_aberto: false, retorno_hoje: false, esperando_desde: null };
    expect(motivoDaFila({ ...base, janela_fecha_em: "2026-11-08T16:00:00Z", caso_aberto: true }, agora)).toBe("janela_fechando");
    expect(motivoDaFila({ ...base, retorno_hoje: true, caso_aberto: true }, agora)).toBe("retorno_hoje");
    expect(motivoDaFila({ ...base, retorno_atrasado: true, caso_aberto: true }, agora)).toBe("retorno_atrasado");
    expect(motivoDaFila({ ...base, caso_aberto: true }, agora)).toBe("caso_com_equipe");
    expect(motivoDaFila(base, agora)).toBe("esperando_resposta");
    expect(motivoDaFila({ ...base, esperando: false }, agora)).toBeNull();
  });

  it("janela fechando só conta quando a bola está com a C01", () => {
    expect(
      motivoDaFila({ esperando: false, janela_fecha_em: "2026-11-08T16:00:00Z", caso_aberto: false, retorno_hoje: false, esperando_desde: null }, agora),
    ).toBeNull();
  });

  it("ordem estável: motivo, quem espera há mais tempo, id", () => {
    const itens = [
      { motivo: "esperando_resposta" as const, esperando_desde: "2026-11-08T14:00:00Z", conversa_id: "b" },
      { motivo: "caso_com_equipe" as const, esperando_desde: null, conversa_id: "z" },
      { motivo: "esperando_resposta" as const, esperando_desde: "2026-11-08T10:00:00Z", conversa_id: "c" },
      { motivo: "esperando_resposta" as const, esperando_desde: "2026-11-08T10:00:00Z", conversa_id: "a" },
    ];
    expect([...itens].sort(compararFila).map((i) => i.conversa_id)).toEqual(["z", "a", "c", "b"]);
  });

  it("haQuanto fala a língua da atendente", () => {
    expect(haQuanto("2026-11-08T14:35:00Z", agora)).toBe("há 25 min");
    expect(haQuanto("2026-11-08T12:00:00Z", agora)).toBe("há 3 h");
    expect(haQuanto("2026-11-05T15:00:00Z", agora)).toBe("há 3 dias");
  });
});
