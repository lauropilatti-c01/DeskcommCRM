/**
 * (C01, -c01.34) PASSAGEM COMBINADA DO RETORNO PEDIDO PELA EQUIPE, NO TURNO EM QUE O CLIENTE RESPONDE.
 *
 * A vendedora pede pelo Claude que a Marina retome a conversa e, se o cliente aceitar, passe para uma
 * pessoa. A decisão é tomada ANTES do modelo, pela resposta do cliente à pergunta fixa de passagem
 * enviada de fato (`decisaoDaResposta`): sim abre o caso (a conversa só passa à pessoa no fim do turno,
 * com o recibo do aviso fixo, `concluirPassagemCombinada`); não encerra o combinado; dúvida ou resposta a
 * outra pergunta não fazem nada.
 *
 * Provado pelo caminho de produção (`runAgentTurn`, modo automático, como a Marina roda), com o mesmo
 * ponto de parada de `o-agente-recebe-o-anuncio-do-contato.test.ts`: a primeira chamada de modelo, sem
 * configuração de IA. Tudo o que se mede aqui acontece antes dela. O bloco do combinado entra no
 * contexto (conferido pela abertura). A atribuição em si (recibo do aviso, cancelamento no meio, aviso
 * que falhou) está em `lib/followup/retorno-da-equipe.test.ts`; o portão do aviso, abaixo.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { runAgentTurn } from '@/lib/agent-engine/agent/inbound-turn';
import { casePromiseGate, type GateContext } from '@/lib/agent-engine/guardrails/before-send';
import { PACING_DEFAULTS } from '@/lib/agent-engine/pacing/defaults';
import { SPINNING_DEFAULTS } from '@/lib/agent-engine/spinning/defaults';
import { avisoDaPassagem, perguntaDaPassagem } from '@/lib/followup/retorno-da-equipe';

const ORG = '22222222-2222-4222-8222-222222222222';
const CONTATO = '33333333-3333-4333-8333-333333333333';
const CONVERSA = '55555555-5555-4555-8555-555555555555';
const PRISCILA = '77777777-7777-4777-8777-777777777777';
const RETORNO = '88888888-8888-4888-8888-888888888888';
const AGORA = new Date('2026-11-18T15:00:00Z');
const ENVIADO = '2026-11-18T13:00:00.000Z';
const depois = (min: number) => new Date(Date.parse(ENVIADO) + min * 60_000).toISOString();
const PERGUNTA = perguntaDaPassagem('Priscila Lopes');

function cenario(pergunta: string, resposta: string, perguntaSaiu = true) {
  const marca = {
    retorno_id: RETORNO,
    enviado_em: ENVIADO,
    pedido_por_nome: 'Maria',
    o_que_perguntar: 'se olhou os planos',
    transferir_para_user_id: PRISCILA,
    transferir_para_nome: 'Priscila Lopes',
  };
  const mensagens = [
    { direction: 'outbound', body: 'Oi! Conseguiu olhar os planos?', sent_at: depois(0), enviada: true },
    { direction: 'inbound', body: 'olhei sim', sent_at: depois(5), enviada: true },
    { direction: 'outbound', body: pergunta, sent_at: depois(6), enviada: perguntaSaiu },
    { direction: 'inbound', body: resposta, sent_at: depois(7), enviada: true },
  ];
  const chamadas: Array<[string, unknown[]]> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    chamadas.push([sql, params]);
    if (sql.includes('c01:retorno-equipe:ler-marca')) return { rows: [{ marca, assigned_to_user_id: null }] };
    if (sql.includes('c01:retorno-equipe:respostas')) return { rows: mensagens };
    if (sql.includes('c01:retorno-equipe:tirar-marca')) return { rows: [], rowCount: 1 };
    if (sql.includes('insert into agent_cases')) return { rows: [{ case_id: 'caso-1' }] };
    if (/from contacts where organization_id = \$1 and id = \$2/.test(sql))
      return { rows: [{ name: 'Cliente', display_name: null, email: null, phone_number: '5511999999999', tags: [], is_blocked: false, is_personal: false, source: null, consent: null, is_anonymized: false }] };
    if (sql.includes('from conversations') && sql.includes('is_group = false')) return { rows: [{ id: CONVERSA }] };
    if (sql.includes('playbook_pointers')) return { rows: [{ layer: 'platform', version_id: 'v1', content: 'p' }] };
    return { rows: [] };
  };
  const recebido: { sufixo?: string } = {};
  const rodar = () =>
    runAgentTurn(
      { log: { info() {}, warn() {}, error() {}, debug() {} }, llmCfg: {}, crmCfg: {}, knobs: { maxSteps: 1 }, clock: () => AGORA } as never,
      { id: '11111111-1111-4111-8111-111111111111', organization_id: ORG, contact_id: CONTATO, kind: 'inbound_turn', payload: {}, attempts: 1, max_attempts: 3, claimed_by: 'w', claimed_at: AGORA } as never,
      { query } as never,
      { workerId: 'w' },
      {
        resolvedAgent: {
          config: {
            agentId: 'agente-1', versionId: 'v1', operationMode: 'automatic', pausedAt: null,
            systemPrompt: 'persona', toolIds: [], casesEnabled: true, handoffKeywords: [], handoffToolEnabled: false,
            historyMessageWindow: 20, historyTokenWindow: 1000,
          },
          routerId: null, intentName: null, confidence: null, outcome: 'fallback',
        },
        channelSessionId: '44444444-4444-4444-8444-444444444444',
        conversationId: CONVERSA,
        inboundMessageId: '66666666-6666-4666-8666-666666666666',
        buildOpening: (args: Record<string, unknown>) => {
          recebido.sufixo = JSON.stringify(args);
          return '';
        },
      } as never,
    ).catch((e: unknown) => e);
  const casos = () => chamadas.filter(([sql]) => sql.includes('insert into agent_cases')).map(([, p]) => p);
  const marcaTirada = () => chamadas.filter(([sql]) => sql.includes('c01:retorno-equipe:tirar-marca')).map(([, p]) => p);
  return { rodar, casos, marcaTirada, recebido };
}

describe('(C01, -c01.34) resposta do cliente à pergunta de passagem, no turno automático', () => {
  it('sim à pergunta fixa, que saiu: caso aberto com a pessoa combinada antes do modelo, e só um', async () => {
    const c = cenario(`Que bom! ${PERGUNTA}`, 'Sim, pode me passar para a Priscila');
    const fim = await c.rodar();
    expect(String(fim)).toMatch(/config LLM/);
    expect(c.casos()).toHaveLength(1);
    expect(c.casos()[0]).toEqual(expect.arrayContaining([ORG, CONVERSA, 'agente-1', 'Cliente aceitou falar com Priscila Lopes']));
    // A pessoa combinada já vai como a da vez: o distribuidor de casos avisa e dá o negócio a ela.
    expect(JSON.parse(String(c.casos()[0]![6])).c01_atendente).toEqual({ user_id: PRISCILA, em: AGORA.toISOString() });
    expect(c.marcaTirada()).toEqual([]);
  });

  it('não: o combinado acaba (sai a marca DESTE retorno) e nenhum caso abre', async () => {
    const c = cenario(PERGUNTA, 'Não quero falar com ela');
    await c.rodar();
    expect(c.casos()).toEqual([]);
    expect(c.marcaTirada()).toEqual([[ORG, CONVERSA, 'c01_retorno_equipe', RETORNO]]);
  });

  it.each([
    ['pergunta do cliente', PERGUNTA, 'Quanto custa?', true],
    ['sim condicionado', PERGUNTA, 'Pode ser sem a Priscila', true],
    ['sim a OUTRA pergunta que cita a pessoa', 'A Priscila já te enviou o cronograma?', 'Sim', true],
    ['sim à pergunta com duas saídas', `${PERGUNTA} Ou prefere continuar comigo?`, 'Sim', true],
    ['a pergunta certa que não saiu', PERGUNTA, 'sim', false],
  ])('%s: nada acontece (nem caso, nem fim do combinado)', async (_n, pergunta, resposta, saiu) => {
    const c = cenario(pergunta, resposta, saiu);
    await c.rodar();
    expect(c.casos()).toEqual([]);
    expect(c.marcaTirada()).toEqual([]);
  });
});

describe('(C01, -c01.34) o aviso de passagem só sai com o caso aberto', () => {
  const ctx = (o: Partial<GateContext>): GateContext => ({
    now: AGORA,
    body: avisoDaPassagem('Priscila Lopes'),
    optedOut: false,
    provider: 'waha',
    pacing: { knobs: PACING_DEFAULTS, state: { lastSentAt: null, sentToday: 0, numberActivatedAt: null }, crmDailyLimit: null },
    spinning: { knobs: SPINNING_DEFAULTS, window: [] },
    promise: { table: null },
    semanticPromise: null,
    disclosure: { template: null, isFirstOutbound: false, mode: 'inject' },
    lgpd: null,
    casesEnabled: true,
    hasOpenCase: false,
    openedCaseThisTurn: false,
    ...o,
  });
  it('com o retorno ativo, prometer passar à pessoa combinada sem caso é vetado; com o caso aberto no turno, passa', () => {
    const alvo = { humanPromiseExtraTargets: ['Priscila'] };
    for (const body of ['Combinado! Vou te passar para a Priscila, ela segue com você.', 'Já passei para a Priscila.']) {
      expect(casePromiseGate.evaluate(ctx({ ...alvo, body })).pass, body).toBe(false);
      expect(casePromiseGate.evaluate(ctx({ ...alvo, body, openedCaseThisTurn: true })).pass, body).toBe(true);
    }
    // A pergunta de passagem é só consentimento: sai sem caso.
    expect(casePromiseGate.evaluate(ctx({ ...alvo, body: perguntaDaPassagem('Priscila Lopes') })).pass).toBe(true);
  });
  it('a fiação: o nome da pessoa combinada entra no alvo do portão no envio da Marina', () => {
    expect(readFileSync('lib/agent-engine/agent/inbound-turn.ts', 'utf8')).toMatch(
      /humanPromiseExtraTargets: agentConfig\?\.handoffKeywords\?\.concat\(nomeDaPassagemCombinada\) \?\? nomeDaPassagemCombinada,/,
    );
  });
});
