/**
 * (C01, -c01.34) PASSAGEM COMBINADA DO RETORNO PEDIDO PELA EQUIPE.
 *
 * A vendedora pede pelo Claude que a Marina retome a conversa e, se o cliente aceitar, passe
 * para uma pessoa nomeada. O que este arquivo prende:
 *   - a ferramenta só existe no turno de RESPOSTA do lead, fora da prévia, com casos ligados e a
 *     marca viva (o retorno de fato saiu);
 *   - a ordem: aceite conferido numa mensagem do lead → caso aberto → aviso → atribuição. O aviso
 *     ("vou te passar para a especialista") é promessa de pessoa: sem caso aberto a trava o veta;
 *   - o modelo que abriu o caso e esqueceu de concluir não deixa a conversa solta: o fim do turno
 *     atribui.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { casePromiseGate, type GateContext } from "@/lib/agent-engine/guardrails/before-send";
import { PACING_DEFAULTS } from "@/lib/agent-engine/pacing/defaults";
import { SPINNING_DEFAULTS } from "@/lib/agent-engine/spinning/defaults";

const FONTE = readFileSync("lib/agent-engine/agent/inbound-turn.ts", "utf8");
function trecho(inicio: string, fim: string): string {
  const i = FONTE.indexOf(inicio);
  const f = FONTE.indexOf(fim, i);
  expect(i, inicio).toBeGreaterThan(-1);
  expect(f, fim).toBeGreaterThan(i);
  return FONTE.slice(i, f);
}
const antes = (corpo: string, a: string, b: string) => {
  expect(corpo.indexOf(a), a).toBeGreaterThan(-1);
  expect(corpo.indexOf(b), b).toBeGreaterThan(corpo.indexOf(a));
};

describe("(C01, -c01.34) passagem combinada no turno do lead", () => {
  const bloco = trecho("const marcaDoRetorno =", "// A tool de conhecimento só entra");

  it("só no turno de resposta, fora da prévia, com casos ligados", () => {
    expect(bloco).toMatch(/!preview && input\.inboundMessageId !== undefined && agentConfig !== null && agentConfig\.casesEnabled/);
    expect(bloco).toMatch(/if \(marcaDoRetorno\?\.transferir_para_user_id && marcaDoRetorno\.transferir_para_nome/);
  });

  it("aceite conferido antes do caso; caso antes do aviso; aviso antes da atribuição", () => {
    const execute = bloco.slice(bloco.indexOf("rawTools.passar_para_pessoa_combinada"));
    antes(execute, "fraseDoLeadConfere(", "await openCase(");
    antes(execute, "await openCase(", "openedCaseThisTurn = true;");
    antes(execute, "openedCaseThisTurn = true;", "if (!leadTemResposta)");
    antes(execute, "if (!leadTemResposta)", "await concluirPassagemCombinada()");
    expect(execute).toMatch(/created_at > \$3[\s\S]{0,120}marca\.enviado_em/);
  });

  it("concluir atribui com trava otimista, apaga a marca e cala o turno", () => {
    const concluir = trecho("const concluirPassagemCombinada = async", "if (marcaDoRetorno?.transferir_para_user_id");
    expect(concluir).toContain("fn_conversation_assign($1, $2, $3, 'transfer', null, true)");
    expect(concluir).toContain("metadata - $3");
    expect(concluir).toContain("passadoAoHumano = true;");
    expect(concluir).toContain("pararDigitando();");
  });

  it("o fim do turno conclui a passagem que o modelo abriu e não fechou", () => {
    const fim = trecho("(C01, -c01.34) O modelo abriu o caso da passagem combinada", "if (runError !== null) {");
    expect(fim).toMatch(/=== 'caso_aberto' && runError === null/);
    expect(fim).toContain("concluirPassagemCombinada()");
  });

  it("o combinado entra na abertura do turno", () => {
    expect(FONTE).toMatch(/marcaDoRetorno \? blocoDoRetornoDaEquipe\(marcaDoRetorno\) : ''/);
  });
});

describe("por que o caso abre antes do aviso", () => {
  const ctx = (o: Partial<GateContext>): GateContext => ({
    now: new Date("2026-11-18T13:00:00Z"),
    body: "Combinado! Vou te passar para a nossa especialista, a Priscila, que segue com você por aqui.",
    optedOut: false,
    provider: "waha",
    pacing: { knobs: PACING_DEFAULTS, state: { lastSentAt: null, sentToday: 0, numberActivatedAt: null }, crmDailyLimit: null },
    spinning: { knobs: SPINNING_DEFAULTS, window: [] },
    promise: { table: null },
    semanticPromise: null,
    disclosure: { template: null, isFirstOutbound: false, mode: "inject" },
    lgpd: null,
    casesEnabled: true,
    hasOpenCase: false,
    openedCaseThisTurn: false,
    ...o,
  });
  it("sem caso o aviso é vetado; com o caso aberto no turno, passa", () => {
    expect(casePromiseGate.evaluate(ctx({})).pass).toBe(false);
    expect(casePromiseGate.evaluate(ctx({ openedCaseThisTurn: true })).pass).toBe(true);
  });
});
