import { configOrigemC01 } from "@/lib/followup/c01-origem";
import { pedidoContinuacaoC01Schema, propostaContinuacaoC01Schema, type PropostaContinuacaoC01 } from "@/lib/followup/c01-continuacao";
import { continuacaoDoTurnoHabilitada, gravarCandidaturaContinuacaoC01 } from "@/lib/followup/c01-continuacao-turno";
import { completarConsultaOfertaC01, ofertasDaConsultaC01, origemDaOfertaEnviadaC01, type OfertaConsultadaC01 } from "@/lib/followup/c01-origem-oferta";
import { lerPoliticaMatricula, prepararMatriculaUmaVez, reciboDaMatriculaSuprimida } from './c01-matricula-uma-vez';
import { lerPassagemAposPreco, marcasDoPrecoComLink } from './c01-passagem-apos-preco';
import { videosDaConsultaC01, origemDoVideoEnviadoC01, type VideoConsultadoC01 } from "@/lib/followup/c01-video-curso";
import { lerJanelaDeFollowup } from './janela-de-followup';
import { prospectingConversationContext } from "@/lib/prospecting/context";
import { setExecutionAgentOperation } from '@/lib/atendimento/fronteira-server';
import type { AgentOperationContext } from '@/lib/ai/agents/operation';
import { TIPOS_DE_CASO, TIPOS_DE_CASO_PARA_A_IA } from "@/lib/ai/case-copy";
import { DEFAULT_CHANNEL_PROVIDER } from '@/lib/channels/capabilities';
import { applyPreviewPolicy, previewGateContext, type TurnPreview } from './preview';
import { claimOfJob } from '../queue/claim';
import { currentExecutionBoundary, guardServiceEffect } from '@/lib/atendimento/fronteira-server';
/**
 * Loop do agente v0 — handler do job `inbound_turn` (F2-09; blueprint 8.8).
 *
 * Cada job vira uma sessão FRESCA do motor LLM (via seam F2-23 — provider
 * instanciado POR CHAMADA, nunca cache por lead em memória de processo): TODO o
 * estado do run (seq de envio, outcomes, mensagens) vive no closure desta
 * invocação — isolamento entre leads por construção (acceptance 3).
 *
 * Ritual imposto pelo RUNTIME, não pelo modelo:
 *   1. abre lendo playbook (system, por ponteiro — F2-07) + checkpoint anterior de
 *      `lead_checkpoints` (compromissos/objeções/next_action + rolling summary) +
 *      `lead_state` (estágio do funil — F2-10) + últimas N mensagens via
 *      get_lead_context (F2-08);
 *   2. o modelo decide tools livremente: `get_lead_context` (releitura),
 *      `send_message` — enviar é SEMPRE tool call (CLAUDE.md princípio 2); texto
 *      direto do modelo NUNCA vira mensagem (é descartado) — e `update_lead_state`
 *      (F2-10): o modelo MARCA avanços; a máquina de estados no código valida e o
 *      avanço é espelhado no CRM (crm_move_lead_stage); falha do espelho NÃO
 *      reverte o harness (fonte da verdade) — vira log + inbox_items;
 *   3. fecha com uma 2ª chamada de modelo (purpose 'checkpoint') que devolve
 *      SOMENTE o JSON do checkpoint, validado por Zod e persistido — mecanismo
 *      escolhido por ser imposto pelo runtime (tool update_checkpoint dependeria
 *      de o modelo lembrar de chamá-la; a chamada de fechamento sempre acontece).
 *
 * Falhas: transporte/tool do CRM viram mensagem de ensino pro modelo no meio do
 * run (padrão F2-08) E erro do job no fim (retry da fila com o ledger segurando
 * duplicata); veto is_blocked cancela o job em definitivo (JobSettledError —
 * main.ts não completa nem re-tenta). PII nunca entra em log/erro de job.
 */
import type pg from 'pg';
import { z } from 'zod';
import { auxModelArgs, type AuxModelArgs } from './aux-model-args';
import type { ChannelAdapter, ChannelSendResult } from '../channel-adapter';

import { withFields, type Logger } from '../obs/logger';
import {
  COLUNAS_DO_FORMULARIO,
  corpoDaMensagem,
  getLeadContext,
  textoDoClienteNaUltimaMensagem,
  type CorpoDaMensagemRow,
  type LeadContext,
  type LeadContextMessage,
  type LeadContextResult,
} from '../edge/crm/get-lead-context';
import { citationsFromHits, searchKnowledge } from './search-knowledge';
import type { CrmEdgeConfig } from '../edge/crm/mcp-client';
import { WahaChannelAdapter } from '../edge/channel/waha-adapter';
// applySendOutcome é disposição de FILA (cancel/reschedule + cache de opt-out), não
// egress de canal — o envio em si vai pelo adapter (ChannelAdapter). Ver F2-25.
import { applySendOutcome } from '../edge/crm/send-message';
// (C01) A posição inicial do turno vem do ledger: re-execução continua de onde parou.
import { conteudoRegistradoNoJob, estadoInicialDoJob, posicaoFalhadaFoiOcupada } from '../edge/crm/send-ledger';
import {
  LlmBudgetExceededError,
  runModelCall,
  tool,
  type CorteDoLaco,
  type LlmEdgeConfig,
  type ModelMessage,
  type ToolSet,
} from '../edge/llm/run-model-call';
// (C01, -c01.3) A falha que vai matar o job: o fail-safe do turno sem resposta roda antes.
import { falhaEsgotaAsTentativas } from './ultima-tentativa';
// (C01, -c01.3) As travas de envio novas, ligadas por organização.
import {
  lerTravasDeEnvioDaOrg,
  TRAVAS_DESLIGADAS,
  type TravasArmadas,
} from '../guardrails/travas-de-envio';
import { lerLinksJaEnviados, lerTextosJaEnviados, linksNoTexto, normalizarLink } from '../guardrails/link-permitido';
// (C01, -c01.14) Consulte antes de enviar: o que o modelo leu e o que o contato já teve.
import { consultaJaFeitaComOContato, leuConsultaDaTabela } from '../guardrails/consulta-antes-de-enviar';
import {
  linksEValoresDosTextos,
  resultadoComErro,
  type LinkEValorArmado,
} from '../guardrails/link-e-valor-de-ferramenta';
import { valoresNoResultado } from '../guardrails/valor-de-ferramenta';
import { textosAfirmaveisNoResultado } from '../guardrails/texto-afirmavel';
import {
  classificarPromessaComTextoAfirmavel,
  textosAfirmaveisDaPromessaNoResultado,
} from '../guardrails/promessa-e-texto-afirmavel';
import type { ProviderRegistry } from '../edge/llm/providers';
import { HANDOFF_REASON_ORCAMENTO } from '../edge/llm/orcamento';
import { abreAvisoDoEspelhoRecusado, mirrorLeadStageToCrm } from '../edge/crm/move-lead-stage';
import { insertInboxItem } from '../db/repository';
import { criarConferidorDeAfirmacoes } from '@/lib/ai/decisao/afirmacao-de-fato';
import { createAdminClient } from '@/lib/supabase/admin';
import { moverLeadParaEtapaDeHandoff } from '@/lib/leads/handoff-stage-move';
import { detectUrgencySignal } from '../guardrails/sinal-de-urgencia';
import { buildNativeMediaParts } from './media-parts';
import {
  copiarFotoNoStorage,
  enviarComFotos,
  LIMITE_DA_LEGENDA,
  prepararFotosDoProduto,
  type CopiarFoto,
  PASTA_DE_TESTE_DE_MIDIA,
  type FotoParaEnvio,
} from './fotos-do-produto';
import { arteAntesDoLink, citaAlgumLink, completarConsultaDaPagina, copiarImagemNoStorage, enfaseDoCard, enviarImagemAntes, enviarImagemDaPagina, escolherComCard, jaRecebeuNaConversa, lerPoliticaDeImagens, paginasDaConsulta, politicaDoTurno, prepararImagemDaResposta, retratoDoEnvio, telefoneE164, type CopiarImagem, type ImagemParaEnvio, type ImagemPreparada, type PaginaConsultada } from './c01-imagens';
import { copiarVideoNoStorage, enviarComVideo, IDENTIDADE_DA_LEGENDA_DO_VIDEO, lerPoliticaDeVideo, ordemComVideo, prepararVideoNativo, videoParaOTelefone, type CopiarVideo, type VideoParaEnvio } from './videos-nativos';
import { enqueueJob, rescheduleJob, type JobRow, type Queryable } from '../queue/queue';
import {
  applyLeadStateUpdate,
  getLeadState,
  type LeadStage,
  type LeadStateRow,
} from './lead-state';

// ── Recorte 1 do #636 ────────────────────────────────────────────────────────
// O checkpoint e a abertura do turno moram em `./abertura/` desde este PR e
// voltam AQUI em reexport (bloco "Recorte 1 do #636", mais abaixo): o caminho
// legado `inbound-turn` é o que os testes e os irmãos buscam, e o grep deles
// não pode quebrar com a extração.
import {
  CHECKPOINT_INSTRUCTION,
  checkpointContentSchema,
  conteudoDoFechamento,
  insertCheckpoint,
  parseCheckpointText,
  type CheckpointContent,
  type LeadCheckpointRow,
} from "./abertura/checkpoint";
import { buildOpeningMessage, ritualBlocks } from "./abertura/ritual";
import { lerLinksDaRespostaDoCaso, type RespostaDoCasoNoTurno } from "./links-da-resposta-do-caso";
import { applySaveLeadNote, buildNotesIndexBlock, getLeadNoteBody } from './lead-notes';
import {
  acrescentarEnviadasAntesNoContexto,
  eReconsultaDoGancho,
  rodarGanchoAntesDoTurno,
  trocarResumoNoContexto,
  type GanchoAntesDoTurnoConfig,
} from './gancho-antes-do-turno';
import { lerCardDoContato, projetarCamposDoCard } from '../edge/crm/card-do-contato';
import { buildCompromissosBlock } from './compromissos-do-contato';
import { buildOrigemBlock } from './abertura/origem-do-contato';
import { agendaNoFechamento } from './abertura/agenda-no-fechamento';
import { applyScheduleFollowup, criarAgendadorC01DoTurno, scheduleFollowupC01ToolSchema, SCHEDULE_FOLLOWUP_C01_DESCRIPTION, type FollowupWindowKnobs } from './schedule-followup';
import { podeExporScheduleFollowup } from '@/lib/followup/callback-policy';
import {
  avisarLeadDaEscalacao,
  avisarLeadLendoOContato,
  CODIGO_DO_VETO,
  type AvisoDeEscalacaoIds,
  type AvisoDeEscalacaoOpts,
  type DesfechoDoAviso,
} from './aviso-de-escalacao';
import {
  applyRequestHumanHandoff,
  buildHandoffSummary,
  detectAmbiguousOptOut,
  detectHumanHandoffRequest,
  isLeadInHandoff,
  performHumanHandoff,
} from './human-handoff';
import {
  maybeCompact,
  renderCompactedSummary,
  trimTranscriptToBudget,
  type CompactionKnobs,
} from './compaction';
import { pruneToolResults, toolPartsAsText, type PruneToolResultsKnobs } from './prune-tool-results';
import {
  classifyStage,
  recordStageDivergenceCandidate,
  renderStageHint,
  type StageClassifierKnobs,
} from './stage-classifier';
import { classificadoresDoTurno } from './classificadores-do-turno';
import { loadPlaybook } from './playbook';
import { promessasEmAberto } from './declaracao';
import {
  projetarContexto,
  projetarRetornoDeTool,
  turnoProjeta,
  type ContextoProjetado,
} from './projecao';
import {
  capacidadesEntreguesAoOperador,
  catalogoEntregueAoOperador,
} from './entrega-de-capacidade';
import { composeSystemPrompt, loadOrgMemory, renderOrgMemory } from './org-memory';
import { matchesHandoffKeyword, type PublishedAgentConfig } from './agent-config';
import { garantirPerguntaDoRoteiro, perguntaDoRoteiroPodeSair, prepararRoteiroDoTurno } from './roteiro-no-turno';
import { validarRespostaDoFluxo } from './flow-validate';
import { moduloLigadoComMemo } from '@/lib/instalacao/modulos';
import { msAteAJanelaAbrir } from './janela-de-atendimento';
import { enviaAvisoForaDoHorario, portasDeProducao } from './aviso-fora-do-horario';
import { janelaDeEnvioAberta, proximaAberturaDaJanela } from '../pacing/engine';
import { loadChannelKnobs } from '../pacing/store';
import { avisarJanelaFechada, resolverAvisoDeJanela } from '../pacing/aviso-de-janela';
import { resolveConversationTurn, type TurnAgentResolution } from './resolve-turn-agent';
import {
  hasOpenCaseForContact,
  getCaseAwaitingLead,
  openCase,
  provideCaseUpdate,
  openHumanCaseInputSchema,
  provideCaseUpdateInputSchema,
} from './human-cases';
import { buildMcpTurnTools } from '../edge/crm/mcp-tools';
import { definicaoNaConexao } from '@/lib/channels/linha-do-espelho';
import { cancelPendingCronsForLead } from '../cron/scheduler';
import {
  latestInboundSignal,
  recentInboundSignal,
  lerSkillPorJulgamento,
  loadSkills,
  MAX_SKILLS_POR_JULGAMENTO,
  matchSkills,
  recordSkillMissCandidates,
  renderMatchedSkillBodies,
  renderSkillIndex,
} from './skills';
import { readSkillReference, skillHasReferences } from './skill-references';
import { READ_ONLY_TOOLS, wrapToolsWithBreaker, type ToolBreakerThresholds } from './tool-breaker';
import {
  loadChannelProvider,
  nomesDasFerramentas,
  runBeforeSend,
  type BeforeSendResult,
  tipoDeEnvio,
} from '../guardrails/before-send';
// (C01) A mesma régua da cadeia para a identidade do envio no ledger (ver `identidadeDoEnvio`).
import { aplicarAjustesDeEstilo, lerAjustesDeEstiloDaOrg } from '../guardrails/ajustes-de-estilo-da-org';
// (C01) O aviso de última tentativa do fail-safe de vocabulário interno.
import { AVISO_DE_ULTIMA_TENTATIVA } from '../guardrails/vazamento-interno';
import { isStatusSendable } from '../../channels/meta/template-binding';
import { capabilitiesOf } from '@/lib/channels/capabilities';
import { renderTemplateBody } from '@/lib/channels/meta/render-template';
import { esperarComoHumano, manterDigitando } from './atraso-humano';
import { aplicarTetoAsNovas, instrucaoDeBolhas, OK_KINDS, sendInBubbles, splitForSend } from './split-message';
import { formatarParaWhatsApp } from './formato-whatsapp';
import { umaRespostaPorTurno } from './c01-uma-resposta-por-turno';
import type { DisclosureMode } from '../guardrails/disclosure/template';
import { decidePromise } from '../guardrails/promise/engine';
import { loadPromiseTable } from '../guardrails/promise/table';
import {
  carregarFontesQueProvamOferta,
  criarEvidenciasComerciaisDoTurno,
} from '../guardrails/promise/evidencias-comerciais';
import { criarRecuperadorDeEvidencias } from '../guardrails/promise/recuperar-evidencias';
import { classifyPromise, memoizarPorCandidata } from '../guardrails/promise/semantic';
import { montarContextoDaRevisao } from '../guardrails/promise/contexto-da-revisao';
import { expectativaDeAtendimento } from '@/lib/escalacao/disponibilidade';
import {
  abrirCasoDoPedidoDePessoa,
  AVISO_AO_MODELO_SEM_FRASE_SEM_PASSAGEM,
  AVISO_AO_MODELO_SEM_PASSAGEM,
  AVISO_DE_ULTIMA_TENTATIVA_SEM_PASSAGEM,
  BLOCO_DO_PEDIDO_DE_PESSOA_SEM_PASSAGEM,
  BLOQUEIO_DO_CASO_POR_ORCAMENTO,
  CASES_SYSTEM_BLOCK_SEM_PASSAGEM,
  CONSULTA_ANTES_DE_ENVIAR,
  estiloViraConteudo,
  fimDoBloqueioSemPassagem,
  FRASE_DE_VERIFICACAO,
  NOME_DA_CONSULTA_ANTES_DE_ENVIAR,
  passagemDesligada,
  RECUSA_DEPOIS_DA_VERIFICACAO,
  RETORNO_DO_CASO_JA_ABERTO_SEM_PASSAGEM,
  RETORNO_DO_CASO_SEM_PASSAGEM,
  notaDoFailSafeNoCasoAberto,
  registrarDuvidaNoCasoAberto,
  registrarNotaNoCasoAberto,
  TITULO_DO_CASO_POR_ORCAMENTO,
  TRANSPARENCIA_SYSTEM_BLOCK_SEM_PASSAGEM,
} from '@/lib/c01/passagem-desligada';
import { passagemDesligadaNaConversa } from '@/lib/c01/passagem-da-conversa';
import {
  montarBriefingDaPassagem,
  type BriefingDaPassagem,
} from '@/lib/escalacao/briefing-da-passagem';
import { diffCheckpoint } from '@/lib/leads/checkpoint-diff';
import { CORRECAO_DO_TURNO_MUDO, turnoMudoPedeCorrecao } from './turno-mudo';
import { criarTravaDeDuplicata } from './near-dup';
import { corposDasPendentes, semAsRetomadas } from '@/lib/c01/memoria-sem-retomadas';
import { vetoReason } from '@/lib/leads/veto-activity';
import { corposEnviadosDesdeUltimaInbound } from './memoria-envio';
import { emitAgentActivityForContact } from '@/lib/leads/agent-activity';
import { resolveActiveLeadForContact, type LeadCandidate } from '@/lib/leads/active-lead';
import { aplicaDestinoDaIntencao, funisDeProdutoDoRoteador } from './destino-da-intencao';
import { recalculaScoreDoLead } from '@/lib/leads/score-writer';
import {
  JAILBREAK_ESCALATION_LEVEL,
  classifyJailbreak,
  escalateJailbreakPromise,
  type JailbreakClassifierKnobs,
  type JailbreakLevel,
} from '../guardrails/jailbreak/classifier';
import { camadaLigada, lerCamadasDaOrg } from '../guardrails/camadas-da-org';
import {
  nivelFinalDaManipulacao,
  perguntarManipulacaoAoJev,
  registrarManipulacaoDoJev,
  type ManipulacaoDoJev,
} from '@/lib/ai/decisao/manipulacao';
import type { DependenciasDoPonto } from '@/lib/ai/decisao/ponto';
import { perguntarUrgenciaAoJev, registrarUrgenciaDoJev } from '@/lib/ai/decisao/urgencia';
import { fusoDaOrganizacao } from './fuso-da-org';
import { renderAgora } from '@/lib/tempo/agora';
import { blocoDoRetornoDaEquipe, concluirPassagemCombinada, lerMarcaDoRetorno, lerRespostaAoRetorno, tirarMarcaDoRetorno, type EstadoDaResposta } from '@/lib/followup/retorno-da-equipe';
import { decidirElegibilidadeDaConversa } from '@/lib/ai/elegibilidade/consulta-pg';
import {
  anotarUltimaInboundVista,
  respostaFicouObsoleta,
  ultimaInboundJaRespondida,
} from './turno-ja-respondido';

/**
 * A descrição da ferramenta `request_human_handoff` nos DOIS lados da chave por
 * assunto jurídico (#2097, #2156).
 *
 * A chave NÃO remove a ferramenta nem cria caminho novo: ela troca só o trecho
 * que manda o modelo passar a conversa em "questão jurídica/financeira
 * sensível". Com a chave desligada, sai SÓ o jurídico: a ferramenta existe com
 * uma frase dizendo que assunto jurídico é o trabalho normal deste atendimento e
 * não é, sozinho, motivo para passar a conversa — o modelo continua livre para
 * passar por reclamação séria, questão financeira sensível, pedido da pessoa ou
 * limite do que pode resolver.
 *
 * O que a chave NÃO toca, por decisão do mantenedor (condições 4 do desenho):
 * `detectHumanHandoffRequest` (o pedido explícito de "quero falar com alguém")
 * e `handoff_keywords` (a escolha de quem configura o agente) continuam sempre
 * ligados.
 *
 * `true` devolve, BYTE A BYTE, a descrição de antes — é a garantia de que quem
 * não mexer em nada não muda nada. O texto de um lado só existe uma vez: quem
 * editar o rodapé altera os dois.
 */
export function descricaoDaFerramentaDePassagem(handoffLegalEnabled: boolean): string {
  return (
    'Passa a conversa para um ATENDENTE HUMANO imediatamente. Use quando o lead pedir para falar com ' +
    'uma pessoa, quando a situação exigir alguém humano ' +
    (handoffLegalEnabled
      ? '(reclamação séria, questão jurídica/financeira sensível) '
      : '(reclamação séria, questão financeira sensível; assunto jurídico é o trabalho normal ' +
        'deste atendimento e não é, sozinho, motivo para passar a conversa) ') +
    'ou quando você atingir o limite do que pode resolver. ' +
    'AVISE O LEAD ANTES: mande uma mensagem dizendo que você vai chamar alguém da equipe e SÓ ENTÃO ' +
    'chame esta ferramenta — depois dela você não consegue mais falar com ele. Se você não avisar, ' +
    'o sistema manda um aviso padrão no seu lugar. Acionada a ferramenta, encerre o turno. ' +
    'NUNCA diga ao lead que "já chamei alguém" ou "já passei para a equipe" sem ter chamado esta ' +
    'ferramenta NO MESMO turno — a frase no passado não substitui a ação, e ninguém é avisado de ' +
    'verdade. Preencha por_que, o_que_tentei e cliente_quer — quem assumir só vê o que você escrever ' +
    'aqui.'
  );
}

/**
 * A TROCA da descrição, num ponto só, exercitável fora do turno.
 *
 * Chamada por `executarTurnoDoAgente` logo abaixo do ponto que REMOVE a
 * ferramenta quando `handoff_tool_enabled` está desligado. Se a ferramenta não
 * está mais no conjunto (chave irmã desligada), aqui não há o que trocar e a
 * função devolve sem tocar em nada — a ausência é da irmã, não dela.
 *
 * `undefined` (fixture antiga que ainda não lê a coluna) conta como LIGADO:
 * é o lado seguro e é o padrão da coluna.
 */
export function aplicaAChaveDeAssuntoJuridico(
  rawTools: Record<string, unknown>,
  handoffLegalEnabled: boolean | undefined,
): void {
  if (handoffLegalEnabled !== false) return;
  const ferramenta = rawTools.request_human_handoff;
  if (typeof ferramenta === 'object' && ferramenta !== null) {
    rawTools.request_human_handoff = {
      ...ferramenta,
      description: descricaoDaFerramentaDePassagem(false),
    };
  }
}

/**
 * Superfície ESTÁTICA das tools do agente (description + inputSchema) — parte do
 * prefixo estável de cache (F2-17). Única fonte: o handler monta as tools reais
 * daqui (+ execute do closure) e `scripts/ops-count-prefix.ts` mede o prefixo
 * real sem precisar de um run. Nada volátil entra aqui, por construção.
 *
 * A descrição de `request_human_handoff` sai de
 * `descricaoDaFerramentaDePassagem(true)` — valor de módulo, constante como o
 * literal que estava aqui, e com UMA fonte só: a versão desligada da frase mora
 * na mesma função, então os dois lados não podem divergir.
 */
export const AGENT_TOOL_DEFS = {
  get_lead_context: {
    description:
      'Relê o contexto curado do lead nesta organização: dados do contato e as últimas mensagens da conversa.',
    inputSchema: z.object({}),
  },
  send_message: {
    description:
      'Envia UMA mensagem de WhatsApp ao lead desta conversa. É o ÚNICO jeito de falar com o lead; texto fora desta tool nunca é enviado.',
    inputSchema: z.object({
      body: z.string().min(1).describe('corpo da mensagem, em pt-br, pronto para envio'),
      produto_codigo: z
        .string()
        .optional()
        .describe(
          'código de um produto do catálogo (o `codigo` de crm_search_products) que tem `fotos`: ' +
            'as fotos dele vão junto, e o texto vira a legenda da primeira',
        ),
      video_chave: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/).optional().describe(
        'Chave de vídeo nativo aprovado no catálogo da organização. Só use chave confirmada; nunca URL. ' +
        'O vídeo sai sem legenda, depois dos parágrafos do corpo e antes do último (a pergunta). Não combine com produto_codigo. ' +
        'Capacidade desligada ou mídia ausente recusa o envio inteiro.',
      ),
    }),
  },
  update_lead_state: {
    description:
      'Marca um avanço REAL no funil deste lead: stage (new → contacted → qualifying → qualified → ' +
      'negotiating → won | lost; só o PRÓXIMO estágio válido — regressão é rejeitada), qualification ' +
      '(budget/authority/need/timeline), next_action e reason (evidência curta do avanço). ' +
      'Nunca invente avanço sem evidência na conversa.',
    // Schema LARGO só para o SDK (o modelo vê os campos); a validação REAL é a
    // whitelist .strict() dentro de applyLeadStateUpdate — campo extra/forjado
    // vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z
      .object({
        stage: z.string().optional().describe('novo estágio do funil (só o próximo válido)'),
        qualification: z
          .object({})
          .passthrough()
          .optional()
          .describe('qualificação: budget, authority, need, timeline'),
        next_action: z
          .string()
          .nullable()
          .optional()
          .describe('próxima ação concreta combinada com o lead'),
        reason: z.string().optional().describe('evidência curta do avanço (vai ao audit do CRM)'),
      })
      .passthrough(),
  },
  schedule_followup: {
    description:
      'Agenda o SEU próprio retorno a este lead num momento futuro (follow-up). Use sempre que ' +
      'prometer voltar a falar depois (ex.: "te retorno amanhã de manhã", "confirmo na segunda"). ' +
      'Um agendamento por promessa; o sistema fará o follow-up sozinho no horário combinado — ' +
      'Só confirme depois de ok=true. Para mudança pedida pelo cliente, use replace_pending_id devolvido pela recusa; depois encerre o turno. ' +
      'Na política C01, o servidor usa a confirmação desta mensagem: pedido direto com dia e hora, ou sim à proposta imediatamente anterior. ' +
      'Proposta demonstrável: Posso te chamar amanhã às 10h? Alternativas, condição e horário vago pedem confirmação; nunca prometa se a ferramenta recusar.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() + guard de prototype pollution dentro de applyScheduleFollowup — campo
    // extra/forjado e data inválida viram erro de ENSINO ao modelo, nunca exceção do SDK.
    inputSchema: z
      .object({
        consent_message_id: z.string().uuid().optional().describe('Mensagem em que a pessoa confirmou o retorno'),
        consent_excerpt: z.string().optional().describe('Trecho literal da confirmação'),
        offered_message_id: z.string().uuid().optional().describe('Mensagem imediatamente anterior que propôs dia e hora, quando a resposta foi sim'),
        replace_pending_id: z.string().optional().describe('ID do retorno existente, somente se o cliente pediu para mudar seu horário'),
        reason: z.string().describe('por que agendar o retorno'),
        promised_at: z
          .string()
          .describe('data/hora ISO 8601 do retorno (no futuro), ex.: "2026-07-15T14:00:00Z"'),
        promise: z.string().describe('o que você prometeu ao lead'),
        context_snapshot: z
          .string()
          .nullable()
          .optional()
          .describe('contexto curto para o seu run futuro'),
      })
      .passthrough(),
  },
  save_lead_note: {
    description:
      'Salva uma nota DURÁVEL na memória deste lead (persiste entre conversas). Use para fatos que ' +
      'você vai querer lembrar depois: preferências, contexto pessoal, restrições, o que já foi ' +
      'oferecido. A headline (linha curta) entra sempre no índice de memória do lead; o corpo completo ' +
      'fica guardado e você o relê sob demanda com get_lead_note. Para CONSOLIDAR notas antigas, ' +
      'liste os ids delas em "supersedes" (você os vê no índice) — elas são removidas ao salvar a nova.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() + guard de prototype pollution dentro de applySaveLeadNote — campo
    // extra/forjado vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z
      .object({
        headline: z.string().describe('linha curta do índice (sempre visível no prompt)'),
        body: z.string().describe('corpo completo da nota (lido sob demanda por get_lead_note)'),
        supersedes: z
          .array(z.string())
          .optional()
          .describe('ids de notas que esta substitui/consolida (vistos no índice de memória)'),
      })
      .passthrough(),
  },
  get_lead_note: {
    description:
      'Lê o CORPO completo de UMA nota da memória deste lead pelo id (o id aparece no índice de memória, ' +
      'entre colchetes). Use quando a headline no índice não bastar e você precisar do detalhe.',
    inputSchema: z
      .object({
        note_id: z.string().describe('id da nota (como aparece no índice, entre colchetes)'),
      })
      .passthrough(),
  },
  search_knowledge: {
    description:
      'Busca na BASE DE CONHECIMENTO da organização (FAQ, políticas, catálogo) os trechos mais ' +
      'relevantes para uma pergunta. Use ANTES de responder qualquer dúvida factual sobre produto, ' +
      'preço, prazo, política ou funcionamento — responda com base nos trechos retornados e não ' +
      'invente o que não encontrar. Sem resultados = diga que vai confirmar, nunca chute.',
    inputSchema: z
      .object({
        query: z.string().min(2).describe('a pergunta ou termos a buscar, em pt-br'),
      })
      .passthrough(),
  },
  request_human_handoff: {
    // Lado LIGADO da chave por assunto jurídico (#2156): o texto inteiro mora
    // em `descricaoDaFerramentaDePassagem`, que também escreve o lado
    // desligado — e é ela quem o handler usa quando a versão desliga a chave.
    description: descricaoDaFerramentaDePassagem(true),
    // Schema LARGO para o SDK (o modelo vê o campo); a validação REAL é a whitelist .strict()
    // + guard de prototype pollution dentro de applyRequestHumanHandoff — campo extra/forjado
    // vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    //
    // ⚠️ ESPELHO: as chaves aqui e as de `requestHumanHandoffInputSchema`
    // (`human-handoff.ts`) são o MESMO conjunto, e
    // `tests/unit/passagem-tool-schema-espelhado.test.ts` as compara. Campo só
    // deste lado = o modelo preenche e a whitelist recusa, virando erro de
    // ensino a cada chamada; campo só do outro = o modelo nunca sabe que existe.
    //
    // Os `.describe()` são o ÚNICO lugar onde o modelo aprende o que escrever, e
    // é por isso que eles trazem exemplo em vez de definição.
    inputSchema: z
      .object({
        motivo_codigo: z
          .string()
          .optional()
          .describe(
            'código do motivo: requested_human quando o cliente pede uma pessoa; critical_stage ' +
              'quando uma etapa exige finalização humana (ex.: concluir um agendamento já coletado). ' +
              'Não use critical_stage só porque o cliente mencionou agendamento. ' +
              'Sem este campo, mantém requested_human. Não altera as condições para encaminhar.',
          ),
        por_que: z
          .string()
          .optional()
          .describe(
            'em uma frase, por que você não consegue resolver e está passando para uma pessoa',
          ),
        o_que_tentei: z
          .array(
            z.object({
              o_que: z
                .string()
                .describe('o que você tentou (ex.: "busquei na base a política de desconto")'),
              desfecho: z.string().optional().describe('no que deu (ex.: "a política só vai até 10%")'),
            }),
          )
          .optional()
          .describe('o que você já tentou, na ordem — evita que a pessoa refaça o mesmo caminho'),
        cliente_quer: z
          .string()
          .optional()
          .describe('o que a pessoa está pedindo, nas palavras dela'),
        reason: z.string().optional().describe('sinônimo antigo de por_que (ainda aceito)'),
      })
      .passthrough(),
  },
  // (C01) Skill do índice puxada por julgamento. A descrição não lista skills: a tool
  // entra no prefixo em cache e precisa ficar estável entre turnos.
  read_skill: {
    description:
      'Carrega o texto completo de UMA skill do índice de skills que NÃO veio neste turno. Use só quando ' +
      'a situação descrita no índice para aquela skill se aplica ao que a pessoa está dizendo agora; na ' +
      'dúvida, não carregue. No máximo 2 por turno. Skill já ativa neste turno ou nome fora do índice ' +
      'volta erro.',
    inputSchema: z
      .object({
        nome: z.string().min(1).describe('nome exato da skill, como aparece no índice de skills'),
      })
      .passthrough(),
  },
  read_skill_reference: {
    description:
      'Lê o conteúdo de UMA reference (arquivo de apoio) do pacote de uma skill situacional que já ' +
      'CASOU neste turno. Use quando o corpo da skill ativa mencionar uma reference e você precisar do ' +
      'detalhe completo dela. Só funciona para skills ativas AGORA — pedir skill não ativa ou caminho ' +
      'fora do manifesto dela volta erro.',
    inputSchema: z
      .object({
        skill_name: z
          .string()
          .min(1)
          .describe('nome da skill ativa neste turno (como aparece no bloco de skills)'),
        ref_path: z.string().min(1).describe('caminho da reference dentro do pacote da skill'),
      })
      .passthrough(),
  },
  open_human_case: {
    description:
      'Abra um caso para um humano de retaguarda quando você NÃO conseguir resolver o pedido do lead ' +
      'sozinho (liberar acesso, corrigir algo num sistema, uma decisão que exige uma pessoa). Você CONTINUA ' +
      'conversando com o lead normalmente — não silencia. Use SEMPRE que for prometer ao lead que alguém vai ' +
      'verificar/resolver: prometer sem abrir o caso é proibido. Isso vale mesmo quando você nomeia a ' +
      'pessoa ("vou confirmar com o Fulano", "já registrei com a equipe") — nomear alguém não abre o caso; ' +
      'só esta ferramenta abre. Chame-a NO MESMO turno em que fizer a promessa, nunca depois.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() openHumanCaseInputSchema (human-cases.ts) — campo extra/forjado vira
    // erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z
      .object({
        title: z.string().describe('título curto, ex.: "Liberar acesso ao painel"'),
        summary: z.string().describe('o que o lead precisa, em pt-br'),
        blocker: z.string().describe('por que você não consegue resolver sozinho'),
        // O assunto serve para quem TRIA a fila separar antes de ler. O detalhe
        // continua no título e no resumo — este campo não os substitui, e por
        // isso a lista é curta: muitas opções produzem classificação
        // inconsistente, e aí o filtro atrapalha em vez de ajudar.
        kind: z
          .enum(Object.keys(TIPOS_DE_CASO) as [string, ...string[]])
          .describe(
            'do que o caso trata, para a equipe triar: ' +
              Object.entries(TIPOS_DE_CASO_PARA_A_IA)
                .map(([k, o]) => `${k} (${o})`)
                .join('; ') +
              '. Na dúvida entre dois, escolha o que descreve o PEDIDO, não o obstáculo.',
          ),
      })
      .passthrough(),
  },
  provide_case_update: {
    description:
      'Quando um caso está esperando informação do cliente e você já colheu essa informação na conversa, ' +
      'use esta tool para devolver a informação ao humano responsável. Não invente — só o que o lead disse.',
    // Schema LARGO para o SDK; a validação REAL é a whitelist .strict()
    // provideCaseUpdateInputSchema (human-cases.ts).
    inputSchema: z
      .object({
        case_id: z.string().describe('id do caso aberto'),
        info: z.string().describe('a informação colhida do lead'),
      })
      .passthrough(),
  },
  send_template: {
    description:
      'Envia um TEMPLATE aprovado do WhatsApp. Use SOMENTE quando o send_message for recusado ' +
      'porque a janela de 24 horas com o contato fechou — a mensagem de erro diz quando é o caso. ' +
      'Você precisa do nome exato do template, do idioma e de um valor para CADA parâmetro. ' +
      'Se faltar valor, a resposta diz quais e você pode chamar de novo; qualquer outro erro ' +
      'significa que um humano precisa agir — encerre o turno sem insistir.',
    inputSchema: z
      .object({
        template_name: z.string().min(1).describe('nome exato do template, como aprovado na Meta'),
        language: z.string().min(2).describe('código do idioma, ex.: pt_BR'),
        values: z
          .record(z.string(), z.string())
          .describe(
            'valor de cada parâmetro, na chave que a tela de templates mostra (ex.: "1", "2")',
          ),
      })
      .passthrough(),
  },
} as const;

const ORIENTACAO_TEXTO_SEM_MIDIA =
  'Se a intenção é enviar texto, faça uma nova chamada com somente body; omita video_chave e produto_codigo, sem marcadores vazios, none ou null.';

/** A capacidade oferecida ao modelo acompanha a política real, sem descartar
 * mídia indevida silenciosamente e transformar sua legenda em mensagem de texto. */
export function schemaDeEnvioDoTurno(videoNativoHabilitado: boolean) {
  if (videoNativoHabilitado) return AGENT_TOOL_DEFS.send_message.inputSchema;
  const semVideo = AGENT_TOOL_DEFS.send_message.inputSchema.omit({ video_chave: true });
  return z.strictObject(semVideo.shape, {
    error: 'Argumento não disponível neste turno. ' + ORIENTACAO_TEXTO_SEM_MIDIA,
  });
}

/**
 * Quantos vetos de `internal_vocabulary_leak` o turno tolera antes de o fail-safe agir
 * (ver o bloco em `send_message.execute`).
 *
 * (C01) O fail-safe NÃO desarma mais o gate. Até aqui, no 2º veto o texto vetado saía
 * para o cliente "com registro" — isto é, o vocabulário interno chegava a quem não podia
 * ler, só que medido. Agora: o 1º veto ensina; o 2º ensina e avisa que é a última
 * tentativa (reescrita limitada, com o motivo do veto); no 3º o texto vetado NÃO sai,
 * o cliente recebe uma frase curta de espera (`FRASE_DE_ESPERA_PADRAO`, configurável),
 * um caso é aberto para uma pessoa da equipe, o lead vai à etapa de passagem e a
 * passagem ao humano fica GRAVADA (`performHumanHandoff`: é o que o início do próximo
 * turno lê). Ninguém fica sem resposta, e nada vetado chega ao cliente.
 */
export const MAX_VETOS_DE_VOCABULARIO_INTERNO = 3;

/**
 * (C01, -c01.3, item 1d) As travas de CONTEÚDO que seguem a mesma régua da de vocabulário
 * interno, cada uma com o seu contador por turno: 1º veto ensina; 2º ensina e avisa que é
 * a última tentativa; no 3º o texto vetado não sai e o turno passa à equipe pelo mesmo
 * caminho (caso, frase de espera, passagem gravada — `passarAoHumanoSemResposta`). Antes,
 * o veto da promessa semântica só ensinava, sem limite: o modelo podia reescrever a mesma
 * promessa até o teto de etapas, com o lead esperando. O valor é o nome legível da trava,
 * que o caso e a passagem mostram.
 */
export const TRAVAS_DE_CONTEUDO_COM_FAIL_SAFE: Readonly<Record<string, string>> = {
  promise_semantic: 'promessa sem respaldo',
  // (C01, -c01.3, item 3a) Ver `link-permitido.ts`.
  link_nao_permitido: 'link que não veio da base',
  // (C01, -c01.3, item 3b) Ver `valor-em-dinheiro.ts`.
  valor_em_dinheiro: 'valor em dinheiro na conversa',
  // (C01, -c01.7) Ver `link-e-valor-de-ferramenta.ts`.
  link_ou_valor_sem_consulta: 'link ou valor que não veio de consulta',
  // (C01, -c01.14) Ver `marcador-entre-colchetes.ts`.
  marcador_entre_colchetes: 'marcador entre colchetes no lugar do conteúdo',
};

/** (C01, -c01.3) O limite das travas de conteúdo: o mesmo da de vocabulário interno. */
export const MAX_VETOS_DE_CONTEUDO = MAX_VETOS_DE_VOCABULARIO_INTERNO;

/**
 * (C01, -c01.3, item 2) As travas de ESTILO, com o seu contador por turno: o 1º veto
 * ensina; no 2º a trava se desarma no turno e a cadeia roda de novo — a mensagem sai
 * como sairia sem ela (no texto longo, dividida como hoje). Estilo não vale o silêncio
 * nem uma passagem à equipe. O valor é a chave da trava em `TravasArmadas`.
 */
export const TRAVAS_DE_ESTILO: Readonly<Record<string, keyof TravasArmadas>> = {
  texto_longo: 'textoLongo',
  linguagem_formal: 'linguagemFormal',
  // (C01, -c01.3, item 3c) Ver `uma-pergunta.ts`.
  uma_pergunta: 'umaPergunta',
  // (C01, -c01.14) Ver `consulta-antes-de-enviar.ts`.
  consulta_antes_de_enviar: 'consultaAntesDeEnviar',
};

/** (C01, -c01.3) O limite das travas de estilo: no 2º veto a trava se desarma. */
export const MAX_VETOS_DE_ESTILO = 2;

/**
 * (C01) O que o cliente lê quando a resposta do modelo não pôde sair (3 vetos de
 * vocabulário interno): curta, sem prazo, sem nome de ferramenta, e verdadeira — uma
 * pessoa da equipe foi acionada pelo caso aberto no mesmo instante. Configurável por
 * `AGENT_FRASE_DE_ESPERA` (knob `fraseDeEspera`). Texto a validar com o operador.
 */
export const FRASE_DE_ESPERA_PADRAO =
  'Para te responder direitinho, vou pedir ajuda à equipe. Uma pessoa continua a conversa com você por aqui.';

/**
 * (C01, revisão da junção da 1.86.0, achado 1) O caso dos fail-safes. Com um caso já
 * aberto na conversa (`case_already_open`), o resumo novo (o texto vetado, o motivo)
 * entra como nota nele — antes o fail-safe seguia como se tivesse aberto e o resumo se
 * perdia. O caso que esperava o cliente volta à equipe (`registrarNotaNoCasoAberto`). Se
 * o caso fechou entre a recusa e a nota, tenta abrir de novo, uma vez. O retorno é o do
 * `openCase`: quem chama segue tratando `case_already_open` como pessoa acionada. A nota
 * que falha fica no log e não derruba o fail-safe (o caso existe).
 */
export async function abrirCasoDoFailSafe(
  pool: pg.Pool,
  ids: Parameters<typeof openCase>[1],
  input: Parameters<typeof openCase>[2],
  log?: { warn(msg: string, fields?: Record<string, unknown>): void },
): ReturnType<typeof openCase> {
  const caso = await openCase(pool, ids, input);
  if (caso.ok || caso.error.code !== 'case_already_open') return caso;
  try {
    const noCaso = await registrarNotaNoCasoAberto(
      pool,
      ids.tenantId,
      ids.conversationId,
      notaDoFailSafeNoCasoAberto(input),
    );
    if (noCaso !== null) return caso;
  } catch (err) {
    log?.warn('fail-safe: a nota no caso já aberto não foi gravada', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return caso;
  }
  return openCase(pool, ids, input);
}

/**
 * (C01, -c01.3, rodada 3) O que a abertura do turno diz quando o índice de notas ou os
 * compromissos não puderam ser lidos: a leitura faltou — nunca "não há".
 */
export const INDICE_DE_NOTAS_NAO_LIDO =
  '— as notas deste lead não puderam ser lidas neste turno. NÃO conclua que não há registro dele: ' +
  'se precisar de algo de antes, pergunte ao cliente.';
export const COMPROMISSOS_NAO_LIDOS =
  '- (os compromissos deste contato não puderam ser lidos neste turno. NÃO afirme que ele tem ou ' +
  'que não tem compromisso marcado.)';

/**
 * (C01) Em que pé ficou a frase de espera do fail-safe, para quem decide o resto do
 * turno e para o que se diz ao modelo:
 * - `entregue`: o canal aceitou (`sent`), ou já tinha aceitado numa execução
 *   anterior do job (`already_sent`) — só aqui o cliente está avisado;
 * - `a_caminho`: o canal segurou (`queued`, sessão fora) e entrega quando voltar —
 *   não se reenvia;
 * - `pendente`: não saiu (`unavailable`, `failed`, veto da cadeia). O erro fica
 *   registrado e o job falha, mas a re-execução NÃO manda a frase: a passagem ao
 *   humano já está gravada e o turno de um lead em handoff é pulado antes de qualquer
 *   envio (achado 2 da quarta revisão adversarial). Quem assume lê na Central que o
 *   cliente NÃO foi avisado (`avisoAoLeadPelaFraseDeEspera`) — a doutrina do autor:
 *   aviso que falha não impede a passagem, e a informação fica com a pessoa;
 * - `nao_sai`: o contato pediu para não receber mensagens (`blocked`); o fim do
 *   turno cancela o job.
 */
/**
 * (C01) Lançado por `enviarPeloCanal` quando um envio chega ao ponto comum — já sob a
 * serialização do número, imediatamente antes do envio físico — DEPOIS de o turno
 * ter passado a uma pessoa. Ferramentas da mesma etapa rodam em paralelo: um
 * `send_template` que conferiu a trava, esperou a consulta do template e entrou na
 * cadeia enquanto o 3º `send_message` vetado ligava o fail-safe chegaria ao canal
 * sem reconferir (achado 3 da segunda revisão adversarial, 03/10/2026). Nada sai; a
 * cadeia desfaz a transação e a ferramenta devolve `turno_passado_ao_humano`. Só a
 * frase de espera do próprio fail-safe passa, e marcada por quem a manda.
 */
export class EnvioAposPassagemAoHumano extends Error {
  constructor() {
    super('envio depois da passagem ao humano: nada saiu');
    this.name = 'EnvioAposPassagemAoHumano';
  }
}
export type DesfechoDaFraseDeEspera = 'entregue' | 'a_caminho' | 'pendente' | 'nao_sai';

/**
 * (C01) Trata, um a um, os desfechos da frase de espera do fail-safe de vocabulário
 * interno (achado 3 da revisão adversarial, 03/10/2026). Antes, qualquer resultado
 * que não fosse veto entrava em `outcomes` e o turno fechava normal: com o canal
 * indisponível (`unavailable`), o cliente ficava sem o aviso, o recibo ficava
 * 'requested' e ninguém voltava para mandá-lo — enquanto o envio normal registra
 * o erro e o job re-tenta. Aqui o `unavailable` registra o erro como lá e o turno
 * falha. `failed` e `blocked` seguem para o fim do turno como todo envio (`failed`
 * falha o job, `blocked` o cancela).
 *
 * (C01, rodada 5) O que a re-execução faz mudou com a passagem gravada: o lead já
 * está em handoff, então o retry é pulado antes de qualquer envio e a frase pendente
 * NÃO sai — nem por este caminho, nem pelo modelo (que não é mais chamado). O que
 * garante que ninguém a espera em vão é a Central: o desfecho vai na passagem
 * (`avisoAoLeadPelaFraseDeEspera`) e quem assume lê "O cliente NÃO foi avisado".
 * Reenviar a frase de forma determinística no retry exigiria furar a trava
 * (`stopGate` lê `force_human`) no início do turno de um lead em handoff — fora
 * desta rodada, limite documentado em `docs/loops/motor-c54.md`.
 */
export function desfechoDaFraseDeEspera(
  espera: BeforeSendResult,
  efeitos: {
    outcomes: ChannelSendResult[];
    noteRunError: (err: Error) => void;
    log: { error(msg: string, fields?: Record<string, unknown>): void };
  },
): DesfechoDaFraseDeEspera {
  if (espera.status === 'vetoed') {
    efeitos.log.error('frase de espera vetada pela cadeia — cliente sem resposta neste turno', {
      code: espera.code,
    });
    efeitos.noteRunError(new Error(`frase de espera vetada: ${espera.code}`));
    return 'pendente';
  }
  const desfecho = espera.outcome;
  efeitos.outcomes.push(desfecho);
  switch (desfecho.kind) {
    case 'sent':
    case 'already_sent':
      return 'entregue';
    case 'queued':
      return 'a_caminho';
    case 'blocked':
      return 'nao_sai';
    case 'failed':
      // O fim do turno falha o job ao ver um `failed` em `outcomes` (mesmo caminho
      // do envio normal); a re-execução é pulada — a passagem já está gravada.
      return 'pendente';
    case 'unavailable':
      efeitos.log.error(
        'frase de espera não saiu: canal indisponível — a passagem ao humano fica gravada e a Central lê que o cliente não foi avisado',
        { reason: desfecho.reason },
      );
      efeitos.noteRunError(
        new Error(
          `frase de espera não enviada: canal indisponível (${desfecho.reason}) — a passagem ao humano fica gravada; a frase não é reenviada`,
        ),
      );
      return 'pendente';
  }
}

/**
 * (C01, rodada 5) O desfecho da frase de espera traduzido para o que
 * `performHumanHandoff` escreve na Central — a pergunta de quem assume é "essa pessoa
 * sabe que estou vindo?". O MESMO vocabulário de `avisarLeadDaEscalacao`, desfecho a
 * desfecho: só `sent`/`already_sent` é cliente avisado; `queued` é fila com o canal
 * fora; veto da cadeia leva o código do gate e o par fechado quando há
 * (`CODIGO_DO_VETO`); `failed`/`unavailable` é falha no envio; `blocked` fica sem par,
 * como lá — inventar um seria escrever na tela uma razão que ninguém mediu.
 */
export function avisoAoLeadPelaFraseDeEspera(espera: BeforeSendResult): DesfechoDoAviso {
  if (espera.status === 'vetoed') {
    const codigo = CODIGO_DO_VETO[espera.code];
    return {
      avisado: false,
      porque: espera.code,
      ...(codigo !== undefined ? { motivoCodigo: codigo } : {}),
    };
  }
  switch (espera.outcome.kind) {
    case 'sent':
    case 'already_sent':
      return { avisado: true };
    case 'queued':
      return { avisado: false, porque: 'na_fila_canal_fora', motivoCodigo: 'na_fila_canal_fora' };
    case 'blocked':
      return { avisado: false, porque: 'contato_bloqueado' };
    case 'failed':
      return { avisado: false, porque: 'canal_falhou', motivoCodigo: 'falhou_no_envio' };
    case 'unavailable':
      return { avisado: false, porque: 'canal_indisponivel', motivoCodigo: 'falhou_no_envio' };
  }
}

/**
 * (C01, -c01.3, rodada 3) O que o lead tem deste job, pelo desfecho do canal: `aceita`
 * (`sent`, `already_sent`), `na_fila` (`queued`: o CRM segura, a sessão está fora) ou
 * `bloqueada` (`blocked`: opt-out). `failed` e `unavailable` não são resposta.
 */
export type RespostaAoLead = 'aceita' | 'na_fila' | 'bloqueada';

/**
 * (C01, -c01.3, rodada 3) O desfecho que a passagem pedida pelo modelo
 * (`request_human_handoff`) grava quando NÃO manda aviso próprio porque o lead já tem
 * resposta deste job. Era sempre `{ avisado: true }`; agora é o desfecho real, no
 * vocabulário de `avisoAoLeadPelaFraseDeEspera`: a resposta aceita pelo canal é o lead
 * avisado (a fala do modelo, como antes); a resposta só na fila do CRM é
 * `na_fila_canal_fora` — o lead ainda não recebeu nada, e quem assume precisa saber
 * disso; o opt-out fica sem par, como lá.
 */
export function avisoPelaRespostaDoTurno(resposta: RespostaAoLead): DesfechoDoAviso {
  switch (resposta) {
    case 'aceita':
      return { avisado: true };
    case 'na_fila':
      return { avisado: false, porque: 'na_fila_canal_fora', motivoCodigo: 'na_fila_canal_fora' };
    case 'bloqueada':
      return { avisado: false, porque: 'contato_bloqueado' };
  }
}

/** O que `gravarPassagemComNovaTentativa` conseguiu. */
export type DesfechoDaGravacaoDaPassagem = 'gravada' | 'gravada_na_segunda' | 'falhou';

/**
 * (C01, rodada 6) Grava a passagem ao humano do fail-safe com UMA nova tentativa
 * imediata quando a primeira falha — e diz a verdade sobre o que fica quando as duas
 * falham.
 *
 * `performHumanHandoff` é at-least-once com escritas separadas, e `force_human` é a
 * PRIMEIRA de propósito (fail-closed: o lead sai do automático antes de qualquer outra
 * coisa). Uma falha entre as escritas deixa a passagem INCOMPLETA — `force_human`
 * gravado sem o silêncio da conversa, os crons cancelados ou o aviso na Central — e o
 * retry do job NÃO a refaz: `isLeadInHandoff` lê `force_human` no início do turno e a
 * re-execução é pulada antes de chegar aqui. O retry só refaz a passagem quando nem
 * `force_human` chegou a ser gravado. É propriedade herdada de todos os gatilhos do
 * autor (palavra-chave, opt-out, orçamento, a ferramenta `request_human_handoff`);
 * neste caminho o caso `guardrail_autofallback`, aberto antes da frase de espera, é o
 * registro que uma pessoa lê — por isso "ninguém avisado" não é o cenário daqui.
 * Limite documentado em `C01.md` (achado 2 da quinta revisão adversarial).
 *
 * A nova tentativa é barata e segura: a ação é idempotente pelo contrato do autor
 * (re-executar no mesmo episódio é no-op semântico). Falhando de novo, o erro não some
 * (`noteRunError`), e o log diz o que pode ter ficado pela metade.
 */
export async function gravarPassagemComNovaTentativa(
  gravar: () => Promise<void>,
  efeitos: {
    noteRunError: (err: Error) => void;
    log: {
      warn(msg: string, fields?: Record<string, unknown>): void;
      error(msg: string, fields?: Record<string, unknown>): void;
    };
  },
): Promise<DesfechoDaGravacaoDaPassagem> {
  const detalhe = (err: unknown) => (err instanceof Error ? err.message.slice(0, 200) : 'erro desconhecido');
  try {
    await gravar();
    return 'gravada';
  } catch (primeiraFalha) {
    efeitos.log.warn('fail-safe de vocabulário interno: a passagem ao humano falhou — nova tentativa imediata', {
      error: detalhe(primeiraFalha),
    });
  }
  try {
    await gravar();
    return 'gravada_na_segunda';
  } catch (err) {
    efeitos.log.error(
      'fail-safe de vocabulário interno: a passagem ao humano falhou duas vezes e pode ter ficado incompleta ' +
        '(force_human gravado sem o silêncio da conversa, os crons cancelados ou o aviso na Central); ' +
        'o retry do job não a refaz — o caso aberto é o registro para a equipe',
      { error: detalhe(err) },
    );
    efeitos.noteRunError(err instanceof Error ? err : new Error(String(err)));
    return 'falhou';
  }
}

/**
 * (C01, rodada 5) O motivo da passagem gravado em `conversations.last_handoff_reason` e
 * no corpo do aviso da Central (`Motivo: …`). Frase legível, não código: sem a linha
 * de `passagens_de_atendimento` (ver o fail-safe em `send_message.execute`), este
 * texto é o único "por quê" que quem assume lê — e a Central não traduz código cru.
 * Constante exportada pela mesma razão de `HANDOFF_REASON_ORCAMENTO`: quem procurar
 * no banco por que a conversa foi parar na fila humana busca por este valor.
 */
export const MOTIVO_DA_PASSAGEM_POR_VOCABULARIO_INTERNO =
  'A revisão automática travou a resposta da IA (vocabulário interno do sistema); uma pessoa precisa responder';

/** (C01, rodada 5) O título do aviso na Central — o mesmo título do caso, com a ação de quem lê. */
export const TITULO_DA_PASSAGEM_POR_VOCABULARIO_INTERNO =
  'Resposta travada pela revisão automática — assumir a conversa';

/**
 * (C01, rodada 8) O motivo da passagem quando o laço do modelo foi cortado pelo teto de
 * tokens da versão ANTES de qualquer mensagem ao lead (achado 1 da sétima revisão
 * adversarial): o mesmo lugar e a mesma régua de `MOTIVO_DA_PASSAGEM_POR_VOCABULARIO_INTERNO`
 * — frase legível em `conversations.last_handoff_reason` e na Central, não código.
 */
export const MOTIVO_DA_PASSAGEM_POR_CORTE =
  'A resposta da IA foi cortada por tamanho antes de sair (teto de tokens da versão); uma pessoa precisa responder';

/** (C01, rodada 8) O título do caso aberto pelo corte. */
export const TITULO_DO_CASO_POR_CORTE = 'Resposta da IA cortada antes de sair';

/** (C01, rodada 8) O título do aviso na Central — o do caso, com a ação de quem lê. */
export const TITULO_DA_PASSAGEM_POR_CORTE = 'Resposta da IA cortada antes de sair — assumir a conversa';

/**
 * (C01, -c01.3, item 1c) Os outros fins de turno sem nenhuma mensagem ao lead que
 * seguem o mesmo fail-safe do corte (caso, frase de espera, passagem gravada): o laço
 * chegou ao teto de etapas ainda pedindo ferramenta; a etapa parou no teto de saída por
 * requisição; a última tentativa do job falhou. A mesma régua dos textos do corte: frase
 * legível, sem código cru e sem prometer prazo.
 */
export const MOTIVO_DA_PASSAGEM_POR_LIMITE_DE_ETAPAS =
  'A IA chegou ao limite de etapas da versão sem responder; uma pessoa precisa responder';
export const TITULO_DO_CASO_POR_LIMITE_DE_ETAPAS = 'IA parou no limite de etapas sem responder';
export const TITULO_DA_PASSAGEM_POR_LIMITE_DE_ETAPAS =
  'IA parou no limite de etapas sem responder — assumir a conversa';
export const MOTIVO_DA_PASSAGEM_POR_TETO_DE_SAIDA =
  'A resposta da IA passou do tamanho máximo por etapa e não saiu; uma pessoa precisa responder';
export const TITULO_DO_CASO_POR_TETO_DE_SAIDA = 'Resposta da IA passou do tamanho máximo e não saiu';
export const TITULO_DA_PASSAGEM_POR_TETO_DE_SAIDA =
  'Resposta da IA passou do tamanho máximo e não saiu — assumir a conversa';
export const MOTIVO_DA_PASSAGEM_POR_FALHA_NA_ULTIMA_TENTATIVA =
  'A IA falhou em todas as tentativas de responder; uma pessoa precisa responder';
export const TITULO_DO_CASO_POR_FALHA_NA_ULTIMA_TENTATIVA = 'IA falhou em todas as tentativas de responder';
export const TITULO_DA_PASSAGEM_POR_FALHA_NA_ULTIMA_TENTATIVA =
  'IA falhou em todas as tentativas de responder — assumir a conversa';

/**
 * (C01, -c01.3) Por que a resposta do turno não sai e o turno passa à equipe: os fins sem
 * nenhuma mensagem ao lead (o corte do laço, a falha na última tentativa) e o limite de
 * vetos de uma trava de conteúdo (`TRAVAS_DE_CONTEUDO_COM_FAIL_SAFE`), em que `texto` é o
 * que o modelo tentou mandar — é o que a pessoa precisa ler para responder no lugar dele.
 */
export type FimSemResposta =
  | CorteDoLaco
  | { motivo: 'falha_na_ultima_tentativa'; erro: string; tentativa: number; tentativas: number }
  | { motivo: 'veto_de_conteudo'; trava: string; vetos: number; texto: string };

/** (C01, -c01.3) O que o caso e a passagem dizem, conforme o fim. */
export interface TextosDoFimSemResposta {
  tituloDoCaso: string;
  resumo: string;
  bloqueio: string;
  motivoDaPassagem: string;
  tituloDaPassagem: string;
}

const SEM_MENSAGEM_NESTE_TURNO = 'Nenhuma mensagem saiu ao cliente neste turno.';
const NENHUMA_AO_CLIENTE = 'e nenhuma mensagem chegou ao cliente neste turno';
const fimDoBloqueio = (oQue: string): string =>
  `Aberto automaticamente: ${oQue}. O sistema manda uma frase de espera ao cliente (a entrega ` +
  'aparece na conversa); uma pessoa precisa responder.';

/**
 * (C01, -c01.3) Os textos do fail-safe do turno sem resposta. O corte pelo teto de
 * tokens mantém os da rodada 8, palavra por palavra (o invariante
 * `c01-corte-antes-do-primeiro-envio` os lê no banco).
 */
export function textosDoFimSemResposta(
  fim: FimSemResposta,
  opcoes?: { semPassagem?: boolean },
): TextosDoFimSemResposta {
  const textos = textosDoFimComPassagem(fim);
  if (opcoes?.semPassagem !== true) return textos;
  // (C01, -c01.15) Com a passagem desligada só o bloqueio muda: no lugar da frase de espera
  // e da passagem, a frase de verificação, e a IA continua na conversa.
  return { ...textos, bloqueio: fimDoBloqueioSemPassagem(oQueDoFim(fim)) };
}

/** (C01, -c01.15) O "o que houve" do bloqueio, por fim, para o texto sem passagem. */
function oQueDoFim(fim: FimSemResposta): string {
  switch (fim.motivo) {
    case 'corte_por_teto_de_tokens':
      return `a resposta da IA foi cortada por tamanho (teto de tokens da versão) antes de sair, ${NENHUMA_AO_CLIENTE}`;
    case 'limite_de_etapas':
      return `a IA chegou ao limite de etapas da versão sem responder, ${NENHUMA_AO_CLIENTE}`;
    case 'teto_de_saida':
      return `a resposta da IA passou do tamanho máximo por etapa e não saiu, ${NENHUMA_AO_CLIENTE}`;
    case 'veto_de_conteudo':
      return (
        `a IA tentou ${fim.vetos} vezes responder e a revisão automática travou a mensagem ` +
        `(${nomeDaTravaDeConteudo(fim.trava)}); ela não saiu e está no resumo deste caso`
      );
    case 'falha_na_ultima_tentativa':
      return `a IA falhou em todas as tentativas de responder, ${NENHUMA_AO_CLIENTE}`;
  }
}

/** O nome legível da trava de conteúdo (a "consulte antes", sem passagem, também conta). */
function nomeDaTravaDeConteudo(trava: string): string {
  if (Object.hasOwn(TRAVAS_DE_CONTEUDO_COM_FAIL_SAFE, trava)) return TRAVAS_DE_CONTEUDO_COM_FAIL_SAFE[trava]!;
  if (estiloViraConteudo(trava, true)) return NOME_DA_CONSULTA_ANTES_DE_ENVIAR;
  return 'revisão automática';
}

function textosDoFimComPassagem(fim: FimSemResposta): TextosDoFimSemResposta {
  switch (fim.motivo) {
    case 'corte_por_teto_de_tokens':
      return {
        tituloDoCaso: TITULO_DO_CASO_POR_CORTE,
        resumo:
          'A IA não chegou a responder: o laço foi cortado pelo teto de tokens da versão ' +
          `(${fim.gastos} tokens em ${fim.etapas} etapa(s); teto ${fim.teto}). ` +
          SEM_MENSAGEM_NESTE_TURNO,
        bloqueio:
          'Aberto automaticamente: a resposta da IA foi cortada por tamanho (teto de tokens da versão) ' +
          'antes de sair, e nenhuma mensagem chegou ao cliente neste turno. O sistema manda uma frase de ' +
          'espera ao cliente (a entrega aparece na conversa); uma pessoa precisa responder.',
        motivoDaPassagem: MOTIVO_DA_PASSAGEM_POR_CORTE,
        tituloDaPassagem: TITULO_DA_PASSAGEM_POR_CORTE,
      };
    case 'limite_de_etapas':
      return {
        tituloDoCaso: TITULO_DO_CASO_POR_LIMITE_DE_ETAPAS,
        resumo:
          'A IA não chegou a responder: o laço de ferramentas chegou ao limite de etapas da versão ' +
          `(${fim.etapas} de ${fim.teto}) ainda consultando. ` +
          SEM_MENSAGEM_NESTE_TURNO,
        bloqueio: fimDoBloqueio(`a IA chegou ao limite de etapas da versão sem responder, ${NENHUMA_AO_CLIENTE}`),
        motivoDaPassagem: MOTIVO_DA_PASSAGEM_POR_LIMITE_DE_ETAPAS,
        tituloDaPassagem: TITULO_DA_PASSAGEM_POR_LIMITE_DE_ETAPAS,
      };
    case 'teto_de_saida':
      return {
        tituloDoCaso: TITULO_DO_CASO_POR_TETO_DE_SAIDA,
        resumo:
          'A IA não chegou a responder: uma etapa parou no tamanho máximo de resposta ' +
          `(${fim.gastos} tokens; teto ${fim.teto > 0 ? fim.teto : 'do próprio modelo'}). ` +
          SEM_MENSAGEM_NESTE_TURNO,
        bloqueio: fimDoBloqueio(
          `a resposta da IA passou do tamanho máximo por etapa e não saiu, ${NENHUMA_AO_CLIENTE}`,
        ),
        motivoDaPassagem: MOTIVO_DA_PASSAGEM_POR_TETO_DE_SAIDA,
        tituloDaPassagem: TITULO_DA_PASSAGEM_POR_TETO_DE_SAIDA,
      };
    case 'veto_de_conteudo': {
      const nome = nomeDaTravaDeConteudo(fim.trava);
      const titulo = `Resposta travada pela revisão automática (${nome})`;
      return {
        tituloDoCaso: titulo,
        resumo: fim.texto,
        // O caso é aberto ANTES da frase: o texto não afirma que o cliente a recebeu.
        bloqueio: fimDoBloqueio(
          `a IA tentou ${fim.vetos} vezes responder e a revisão automática travou a mensagem (${nome}); ` +
            'ela não saiu',
        ),
        motivoDaPassagem: `A revisão automática travou a resposta da IA (${nome}); uma pessoa precisa responder`,
        tituloDaPassagem: `${titulo} — assumir a conversa`,
      };
    }
    case 'falha_na_ultima_tentativa':
      return {
        tituloDoCaso: TITULO_DO_CASO_POR_FALHA_NA_ULTIMA_TENTATIVA,
        resumo:
          `A IA não chegou a responder: a tentativa ${fim.tentativa} de ${fim.tentativas} também falhou ` +
          `(${fim.erro}). Nenhuma mensagem saiu ao cliente.`,
        bloqueio: fimDoBloqueio(`a IA falhou em todas as tentativas de responder, ${NENHUMA_AO_CLIENTE}`),
        motivoDaPassagem: MOTIVO_DA_PASSAGEM_POR_FALHA_NA_ULTIMA_TENTATIVA,
        tituloDaPassagem: TITULO_DA_PASSAGEM_POR_FALHA_NA_ULTIMA_TENTATIVA,
      };
  }
}

/** (C01) O que o modelo lê sobre a frase de espera, conforme o desfecho — nunca "o cliente recebeu" sem ter recebido. */
export const AVISO_AO_MODELO_POR_DESFECHO: Record<DesfechoDaFraseDeEspera, string> = {
  entregue:
    'O cliente recebeu uma frase de espera e a conversa passou a uma pessoa da equipe.',
  a_caminho:
    'A conversa passou a uma pessoa da equipe; o canal entrega a frase de espera ao cliente quando a sessão voltar.',
  pendente:
    'A conversa passou a uma pessoa da equipe; a frase de espera ao cliente não saiu, e a equipe lê isso na Central.',
  nao_sai:
    'A conversa passou a uma pessoa da equipe; o cliente pediu para não receber mensagens e a frase de espera não sai.',
};

/**
 * Quantos vetos de `clinical_claim` o turno tolera antes do fail-safe. A saída aqui é
 * a OPOSTA da do vocabulário interno: aquele solta o envio, este NUNCA solta — uma
 * frase com diagnóstico ou dose não sai por insistência do modelo. O que o fail-safe
 * faz é chamar a equipe (abre um caso), e aí o modelo tem uma saída honesta: dizer que
 * a equipe vai falar com a pessoa, que agora é verdade.
 */
export const MAX_VETOS_DE_AFIRMACAO_CLINICA = 2;

/**
 * O mesmo degrau para o veto de `false_empty_inbound`, e pela mesma assimetria.
 *
 * Sem teto, o contador só subia: um falso positivo teimoso da detecção calava o
 * turno INTEIRO — o cliente ficava sem resposta por causa de uma frase nossa,
 * não de uma frase dele. Medido no regex desta entrega, num corpus de 6 frases
 * legítimas de atendimento, 1 disparava o veto. Uma barreira de conteúdo que
 * não sabe desistir troca um erro visível (a frase falsa) por um invisível (o
 * silêncio), e o invisível é pior: ninguém o percebe do lado de cá.
 *
 * Soltar NÃO é soltar calado — o fail-safe registra (`runLog.warn`), que é o
 * laço de retorno: o turno em que a barreira errou fica legível depois.
 */
export const MAX_VETOS_DE_FALSO_VAZIO = 2;

/**
 * Teto de mensagens FÍSICAS enviadas ao lead por turno quando `knobs.maxSendsPerTurn`
 * está ausente (testes) — produção sempre recebe o knob do env (MAX_SENDS_PER_TURN).
 *
 * Existe porque NENHUM gate de before-send limita CONTAGEM por turno — `pacing` só
 * limita RITMO (tempo entre envios), não quantidade. Sem este teto, um modelo que
 * decida tratar uma lista de perguntas de qualificação como uma mensagem por pergunta
 * (em vez de perguntar uma e esperar a resposta) só para no teto genérico de STEPS do
 * loop de tools (AGENT_MAX_STEPS) — e esse teto conta QUALQUER tool, não só envio.
 * Medido em produção: um lead recebeu 8 mensagens seguidas do mesmo turno.
 */
export const DEFAULT_MAX_SENDS_PER_TURN = 3;

/**
 * Job já saiu de 'running' por decisão do próprio run (ex.: cancelJob no veto
 * is_blocked) — o worker NÃO deve completar nem re-tentar. main.ts trata via
 * failJob, que no-opa (lease já não é dele) — estado final é o que o run deixou.
 */
export class JobSettledError extends Error {
  override readonly name = 'job_settled';
}

// Shape que o drain (F2-05) grava no payload do job — organization/lead vêm da
// ROW do job (fonte confiável), nunca daqui; o payload só carrega ponteiros do CRM.
const inboundTurnPayloadSchema = z
  .object({
    conversation_id: z.string().uuid(),
    contact_id: z.string().uuid(),
    channel_session_id: z.string().uuid(),
    inbound_message_id: z.string().uuid(),
    crm_event_id: z.string().uuid(),
  })
  .passthrough();

/**
 * O evento já traz o id exato da mensagem que acordou o agente. Ler o "último
 * inbound" da conversa novamente abre uma corrida: outro evento do canal pode
 * entrar entre o despacho e o turno, e o agente passa a responder ao registro
 * errado. A resposta deve sempre usar esta linha canônica.
 *
 * ⚠️ Ela é COMPOSTA pelo mesmo caminho do histórico (`corpoDaMensagem`), nunca
 * pela coluna `body` crua. Áudio e foto chegam do WhatsApp sem legenda — `body`
 * NULL e o conteúdo no derivado (transcrição/visão, gravado DEPOIS pelo
 * `workers/media-derive-worker.ts`: é essa a corrida que se mede aqui) ou no
 * marcador `[tipo]`. Lida crua, a linha canônica valia `''` enquanto o histórico
 * logo abaixo mostrava o texto do cliente — e os DOIS lados do defeito saem
 * daqui: a abertura anunciava "não há texto utilizável" sobre uma mensagem que
 * tem texto, e a barreira do falso-vazio desarmava, porque
 * `claimsCurrentInboundIsEmpty` devolve `false` quando o texto canônico é `''`.
 * (issue #617)
 *
 * Exportada só para o teste: o recorte (org + conversa + id + `direction`) é o
 * que impede um id de outra conversa — ou uma outbound — de virar "a mensagem
 * atual", e um recorte não se prova lendo a chamada.
 */
export async function loadInboundBodyForJob(
  db: Queryable,
  input: { tenantId: string; conversationId: string; inboundMessageId: string },
): Promise<string | null> {
  return (await mensagemFixadaDoJob(db, input))?.corpo ?? null;
}

/**
 * (C01, -c01.5) A linha canônica do job e se ela é uma resposta de formulário (que fica
 * fora das checagens determinísticas, como em `semRespostasDeFormulario`).
 */
export async function mensagemFixadaDoJob(
  db: Queryable,
  input: { tenantId: string; conversationId: string; inboundMessageId: string },
): Promise<{ corpo: string; formulario: boolean } | null> {
  const result = await db.query<CorpoDaMensagemRow>(
    `select type, body, media_url, media_storage_path, media_derived_text,
            ${COLUNAS_DO_FORMULARIO}
       from messages
      where organization_id = $1
        and conversation_id = $2
        and id = $3
        and direction = 'inbound'
      limit 1`,
    [input.tenantId, input.conversationId, input.inboundMessageId],
  );
  const row = result.rows[0];
  return row === undefined ? null : { corpo: corpoDaMensagem(row), formulario: row.e_formulario === true };
}

/**
 * Recorte 1 do #636: o checkpoint (schema, ROW, instrução do fechamento,
 * gravação e parse) e a abertura (`ritualBlocks` + `buildOpeningMessage`) moram
 * em `./abertura/` desde este PR — este arquivo orquestra.
 *
 * O reexport AQUI não é enfeite: é por `inbound-turn` que os testes e os irmãos
 * (follow-up, resposta de caso, retomada da escalação) buscam estes símbolos, e
 * o grep deles tem de continuar achando. Trocar os chamadores de lugar é
 * recorte posterior — não este.
 */
export {
  CHECKPOINT_INSTRUCTION,
  checkpointContentSchema,
  parseCheckpointText,
  ritualBlocks,
  buildOpeningMessage,
};
export type { CheckpointContent, LeadCheckpointRow };

/**
 * Reexportado do módulo puro, onde ele PRECISA morar: o caminho legado
 * (`workers/ai-response-worker.ts`) grava a mesma razão e não pode importar este
 * arquivo. Fica visível aqui porque é daqui que o engine a grava.
 */
export { HANDOFF_REASON_ORCAMENTO };

/**
 * Primeira linha do resumo que vai ao humano quando o orçamento interrompe o
 * turno. É TEXTO FIXO, e tem de ser: o desvio existe porque não há orçamento
 * para chamar o modelo, então gerar este resumo por LLM seria gastar exatamente
 * o que acabou de ser recusado. O contexto útil vem logo abaixo, do checkpoint
 * durável (`buildHandoffSummary`), que também não custa token nenhum.
 */
export const RESUMO_DO_HANDOFF_POR_ORCAMENTO =
  'A IA parou de responder porque o teto de gasto mensal com IA desta organização foi ' +
  'atingido — o lead NÃO pediu atendimento humano. Assuma a conversa; para devolvê-la ao ' +
  'atendimento automático, ajuste o teto em Uso de IA › Orçamento e use "Devolver ao ' +
  'automático" no cabeçalho da conversa.';

/** Título do item da Central que este handoff abre — rótulo visível, logo constante. */
export const TITULO_DO_HANDOFF_POR_ORCAMENTO = 'Teto de gasto com IA atingido — assumir a conversa';

/**
 * ORÇAMENTO ESGOTADO NÃO PODE VIRAR SILÊNCIO PARA O LEAD.
 *
 * `aplicarOrcamento` recusa a chamada ANTES de sair byte para o provedor
 * (`../edge/llm/run-model-call.ts`), e a exceção subia direto para o `catch` do
 * worker. Do lado de fora, no WhatsApp, isso é uma pessoa que perguntou alguma
 * coisa e não recebeu resposta nenhuma — nem da IA, nem de gente. A proteção que
 * existe para salvar dinheiro quebrava o invariante 4 da doutrina do Sistema
 * Vivo: nenhuma demanda sem próximo passo.
 *
 * A resposta certa já existe no repositório e é feita exatamente para isto:
 * `performHumanHandoff` transiciona a conversa `ai_handling`→`pending` (fila
 * humana), silencia o bot, cancela os follow-ups agendados do lead e abre um
 * `agent_inbox_items` kind `handoff` — TUDO em banco, SEM GASTAR UM TOKEN, o que
 * aqui não é detalhe: o motivo do desvio é justamente não haver orçamento. Por
 * isso o resumo é texto fixo mais o checkpoint durável, nunca um resumo gerado.
 *
 * RELANÇA sempre. Quem decide o destino do job é a fila
 * (`workers/agent-worker/main.ts` manda erro terminal para `cancelJob`, não para
 * `failJob`). Engolir aqui trocaria uma falha visível por uma silenciosa, e pior:
 * o turno seguiria para o fechamento como se o modelo tivesse respondido.
 *
 * Se o PRÓPRIO handoff falhar (banco fora), a exceção DELE é que sobe — e é o
 * comportamento certo: ela não é terminal, então o job re-tenta e o handoff volta
 * a ser tentado. Preservar o erro de orçamento aqui faria o job ser cancelado com
 * o lead ainda no vácuo, que é o defeito que esta função existe para fechar.
 *
 * É função de módulo, e não closure do turno, para poder ser exercitada sozinha:
 * o caminho de erro de um turno de agente é caro demais para se provar só de
 * ponta a ponta, e o que precisa ser provado aqui é pequeno e exato.
 *
 * ═══ POR QUE ELA ENVOLVE O TURNO INTEIRO, E NÃO AS CHAMADAS DE MODELO ═══
 *
 * A primeira versão envolvia as DUAS chamadas diretas de `runModelCall` do
 * turno. Estava errada, e do jeito mais silencioso possível: o turno faz outras
 * chamadas de modelo ANTES delas, por funções auxiliares —
 * `classifyStage` (`stage-classifier.ts`, purpose `stage_classifier`, roda em
 * TODO turno porque `main.ts` monta `stageClassifier: {…}` como literal de
 * objeto, sempre definido) e `maybeCompact`/flush (`compaction.ts`, purposes
 * `compaction`/`flush`). Nenhum desses purposes está em `PURPOSES_ISENTOS`, e
 * nenhum tinha try/catch: com o teto estourado, o erro subia do classificador
 * ANTES de a escolta existir, o handoff NUNCA rodava, e o worker — que lê
 * `terminal` e chama `cancelJob` — descartava o job. Lead no vácuo, sem retry,
 * sem alerta. A escolta cobria o caso raro e faltava no dominante.
 *
 * Envolver o turno inteiro é o único desenho que não envelhece: não há lista de
 * auxiliares a manter, e o auxiliar que alguém acrescentar amanhã já nasce
 * coberto. `briefingDoCheckpoint` é uma FUNÇÃO resolvida dentro do catch (e não um
 * valor pronto), porque no caminho novo a escolta abre antes de o checkpoint ter
 * sido lido — e ler o checkpoint no caminho feliz seria uma query a mais por
 * turno para um texto que quase nunca é usado.
 */
export async function comHandoffSeOrcamentoAcabar<T>(
  ctx: {
    pool: pg.Pool;
    tenantId: string;
    leadId: string;
    conversationId: string;
    /**
     * Resolvido SÓ no caminho de erro: montado do checkpoint durável, zero LLM.
     *
     * Devolve o BRIEFING inteiro, e não só o texto, porque a linha da passagem
     * guarda as quatro colunas que ele carrega. Um campo, um significado: "o
     * contexto que vai para quem assume".
     */
    briefingDoCheckpoint: () => Promise<BriefingDaPassagem>;
    /**
     * Avisa o lead de que uma pessoa vai assumir, ANTES do handoff.
     *
     * Também resolvido só no caminho de erro, e pela mesma razão do resumo: o
     * caminho feliz não deve pagar por nada disto. O aviso é texto de CÓDIGO,
     * então não gasta um token — o que aqui não é detalhe, é o único jeito de
     * ele existir: o motivo do desvio é justamente não haver mais orçamento.
     */
    avisarLead: (corpo?: string) => Promise<DesfechoDoAviso>;
    /**
     * (C01, -c01.15, P3) O agente da conversa tem a passagem desligada? Resolvido só no
     * caminho de erro. Ausente: a passagem de hoje.
     */
    passagemDesligada?: () => Promise<boolean>;
    log: Logger;
  },
  chamada: () => Promise<T>,
): Promise<T> {
  try {
    return await chamada();
  } catch (err) {
    if (!(err instanceof LlmBudgetExceededError)) throw err;
    const doCheckpoint = await ctx.briefingDoCheckpoint();
    // (C01, -c01.15, P3) Passagem desligada: a IA para do mesmo jeito (o erro sobe), mas a
    // conversa não cala. Abre um caso para a equipe e, só quando o caso é novo, manda a
    // frase de verificação pela cadeia de envio (janela de 24 h, bloqueio e opt-out valem;
    // se não puder sair, não sai). Sem `performHumanHandoff`: sem `force_human` e sem
    // silêncio. Erro ao abrir o caso sobe e o job re-tenta, como o da passagem.
    if (ctx.passagemDesligada !== undefined && (await ctx.passagemDesligada())) {
      const caso = await abrirCasoDoPedidoDePessoa(
        ctx.pool,
        { tenantId: ctx.tenantId, leadId: ctx.leadId, conversationId: ctx.conversationId, agentId: null },
        {
          pendentes: [],
          titulo: TITULO_DO_CASO_POR_ORCAMENTO,
          resumo: (doCheckpoint.body.trim() !== '' ? doCheckpoint.body : TITULO_DO_CASO_POR_ORCAMENTO).slice(0, 4_000),
          bloqueio: BLOQUEIO_DO_CASO_POR_ORCAMENTO,
          motivoDaEtapa: 'orcamento_sem_passagem',
          origem: 'guardrail_autofallback',
          log: ctx.log,
        },
      );
      let avisado = false;
      if (!caso.jaHavia) {
        try {
          avisado = (await ctx.avisarLead(FRASE_DE_VERIFICACAO)).avisado;
        } catch (erroDoAviso) {
          ctx.log.warn('frase de verificação falhou depois do caso por orçamento', {
            error:
              erroDoAviso instanceof Error ? erroDoAviso.message.slice(0, 200) : 'erro desconhecido',
          });
        }
      }
      ctx.log.warn('turno interrompido pelo teto de gasto — passagem desligada: caso aberto, conversa sem silêncio', {
        caso_ja_aberto: caso.jaHavia,
        lead_avisado: avisado,
      });
      throw err;
    }
    // AVISA antes de silenciar — ver a nota de ORDEM no gatilho determinístico:
    // `performHumanHandoff` arma a trava que o gate de envio lê, então a única
    // janela em que o aviso passa é ANTES dela.
    //
    // O try/catch NÃO é defesa contra o emissor de hoje (`avisarLeadLendoOContato`
    // já promete não lançar) — é contra a dependência que a ordem cria. Sem ele,
    // um canal fora do ar faria o cliente perder o aviso E o atendente, quando o
    // pior dos dois já teria acontecido no primeiro. Medido por
    // `tests/unit/handoff-por-orcamento.test.ts` ("aviso que falha NÃO impede a
    // passagem"), que reprovava a versão anterior desta linha.
    let aviso: DesfechoDoAviso;
    try {
      aviso = await ctx.avisarLead();
    } catch (erroDoAviso) {
      ctx.log.warn('aviso ao lead falhou antes da passagem por orçamento', {
        error:
          erroDoAviso instanceof Error ? erroDoAviso.message.slice(0, 200) : 'erro desconhecido',
      });
      aviso = { avisado: false, porque: 'erro_no_envio' };
    }
    // O texto fixo fica NA FRENTE do contexto acumulado, como antes: ele é o que
    // diz a quem assume que o cliente NÃO pediu uma pessoa — sem isso o
    // atendente responde a um pedido que não houve. Nenhum modelo é chamado
    // aqui, e é o ponto: o motivo do desvio é justamente não haver orçamento.
    const briefing: BriefingDaPassagem = {
      ...doCheckpoint,
      body: `${RESUMO_DO_HANDOFF_POR_ORCAMENTO}\n\n${doCheckpoint.body}`,
    };
    await performHumanHandoff(
      ctx.pool,
      { tenantId: ctx.tenantId, leadId: ctx.leadId, conversationId: ctx.conversationId },
      {
        reason: HANDOFF_REASON_ORCAMENTO,
        conversationSummary: briefing.body,
        inboxTitle: TITULO_DO_HANDOFF_POR_ORCAMENTO,
        passagem: { origem: 'teto_de_gasto', motivoCodigo: 'orcamento_de_ia', briefing },
        avisoAoLead: aviso,
        log: ctx.log,
      },
    );
    ctx.log.warn('turno interrompido pelo teto de gasto — conversa devolvida à fila humana', {
      lead_avisado: aviso.avisado,
    });
    throw err;
  }
}

/**
 * O resumo que vai ao humano quando o orçamento interrompe o turno, lido do
 * checkpoint durável. Falhar aqui NÃO pode impedir o handoff: sem resumo o
 * humano assume com menos contexto; sem handoff ele não assume nada.
 */
async function briefingDoCheckpointDuravel(
  pool: pg.Pool,
  tenantId: string,
  leadId: string,
  log: Logger,
): Promise<BriefingDaPassagem> {
  const montar = (checkpoint: Awaited<ReturnType<typeof latestCheckpoint>>) =>
    montarBriefingDaPassagem({ checkpoint, motivo: { codigo: 'orcamento_de_ia' } });
  try {
    return montar(await latestCheckpoint(pool, tenantId, leadId));
  } catch (err) {
    log.warn('resumo do checkpoint não pôde ser lido — o handoff segue sem ele', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return montar(null);
  }
}

/**
 * (C01, -c01.3, rodada 3) Até onde a preparação do turno chegou: o que a escolta
 * `comPassagemSeAPreparacaoFalhar` precisa saber para decidir a passagem. O turno a
 * preenche à medida que passa por cada ponto.
 */
export interface MarcaDaPreparacao {
  /** O agente fala neste turno: o turno passou da guarda do modo (pausado, assistido). */
  agenteFala: boolean;
  /** O agente resolvido: autor do caso e ator do envio da frase. */
  agentId: string | null;
  /**
   * Os desvios determinísticos (pedido de humano, suspeita de opt-out) foram conferidos
   * e não dispararam. Antes disso, a escolta confere ela mesma a suspeita de opt-out.
   */
  desviosConferidos: boolean;
  /** O corpo do turno começou: dali em diante quem decide é o `catch` do turno. */
  corpoComecou: boolean;
  /**
   * (Rodada 3b) O contexto de operação do agente lido na guarda do modo: vai com a frase
   * de espera até a cadeia e o canal, que reconferem o modo no envio (o agente pausado ou
   * passado para assistido depois do caso aberto não fala). `null` sem revisão de
   * operação (como nos outros envios do turno).
   */
  agentOperation: AgentOperationContext | null;
  /**
   * (C01, -c01.15) O agente resolvido tem a passagem desligada: a escolta abre o caso e
   * manda a frase de verificação, sem gravar passagem (`passagemDesligada`).
   */
  passagemDesligada?: boolean;
}

export const marcaDaPreparacaoNova = (): MarcaDaPreparacao => ({
  agenteFala: false,
  agentId: null,
  desviosConferidos: false,
  corpoComecou: false,
  agentOperation: null,
});

/**
 * (C01, -c01.3, rodada 3) A FALHA NA PREPARAÇÃO DO TURNO, NA ÚLTIMA TENTATIVA, PASSA À
 * EQUIPE.
 *
 * O `catch` da última tentativa (item 1c-i) cobre o corpo do turno, e a rodada 2 levou
 * até ele a falha da compactação. O resto da preparação — playbook, checkpoint, contexto
 * do lead, ledger, travas — ficava fora: um `statement_timeout` numa dessas leituras, na
 * última tentativa, levava o job a 'dead' sem caso, sem frase de espera e sem passagem
 * (achado 2 da 2ª revisão adversarial da -c01.3). Esta escolta envolve o turno inteiro,
 * como a do orçamento, e só age quando:
 *
 * - o agente fala neste turno (`marca.agenteFala`): antes da guarda do modo a escolta
 *   não sabe se o agente está pausado ou assistido — nesses, nada sai;
 * - o corpo do turno ainda não começou (`marca.corpoComecou`): dali em diante o `catch`
 *   do turno decide, com o estado do turno na mão;
 * - o turno fala com o lead e a falha esgota as tentativas (`falhaEsgotaAsTentativas`:
 *   lease, o que a fila cancela ou adia, o teto de orçamento — que a escolta de fora
 *   trata).
 *
 * As leituras auxiliares que podem faltar sem risco (o índice de notas, os compromissos,
 * a contagem de notas do log) degradam no próprio turno, com aviso no log: o turno
 * segue e responde. O que sobra chega aqui. O erro ORIGINAL sobe sempre.
 */
export async function comPassagemSeAPreparacaoFalhar<T>(
  ctx: {
    pool: pg.Pool;
    job: JobRow;
    conversationId: string;
    channelSessionId: string;
    marca: MarcaDaPreparacao;
    /** O canal do turno, com o agente como ator — criado só no caminho de erro. */
    canal: (agentId: string | null) => ChannelAdapter;
    fraseDeEspera: string;
    now: () => Date;
    log: Logger;
    disclosureMode?: 'inject' | 'veto';
    sleep?: (ms: number) => Promise<void>;
  },
  chamada: () => Promise<T>,
): Promise<T> {
  try {
    return await chamada();
  } catch (err) {
    if (
      ctx.marca.agenteFala &&
      !ctx.marca.corpoComecou &&
      turnoVaiFalarComOLead(ctx.job) &&
      falhaEsgotaAsTentativas(ctx.job, err)
    ) {
      await passarAoHumanoPelaFalhaNaPreparacao(ctx, err);
    }
    throw err;
  }
}

/**
 * A passagem da escolta acima. NUNCA lança: cada passo que falha fica no log e o job
 * morre com o erro original.
 *
 * Reconcilia antes do caso: o ledger deste job já tem resposta aceita ou com o canal
 * (`estadoInicialDoJob`, a mesma leitura do turno, inclusive o que o gancho antes do
 * turno enviou, `doGancho`) → não dispara; o lead já está em
 * passagem → não dispara. Sem conseguir ler os dois, não dispara (limite documentado em
 * `C01.md`): a frase às cegas poderia ser a segunda mensagem a um lead já respondido ou
 * já passado. Antes dos desvios determinísticos (`marca.desviosConferidos`), confere a
 * suspeita de opt-out nas mensagens sem resposta: com ela, ou sem conseguir lê-las, a
 * passagem sai SEM a frase — quem pediu para parar não recebe mensagem automática.
 */
async function passarAoHumanoPelaFalhaNaPreparacao(
  ctx: Parameters<typeof comPassagemSeAPreparacaoFalhar>[0],
  err: unknown,
): Promise<void> {
  const { pool, job, log, marca } = ctx;
  const tenantId = job.organization_id;
  const leadId = job.contact_id;
  if (leadId === null) return;
  const erro = `preparação do turno: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200);
  try {
    const estado = await estadoInicialDoJob(pool, { tenantId, jobId: job.id });
    // (C01, -c01.5) O que o gancho antes do turno enviou neste job (posições negativas,
    // `doGancho`) também é resposta: o formulário já saiu, e a frase de espera com a
    // passagem por cima dele calaria a resposta que o lead mandar. O `enviar_antes`
    // (-c01.15) fica fora de `doGancho`: não responde à mensagem, o turno passa.
    if (estado.enviadas + (estado.doGancho ?? 0) > 0) {
      log.info('falha na preparação na última tentativa: o lead já tem resposta deste job — sem passagem', {
        erro,
      });
      return;
    }
    if (await isLeadInHandoff(pool, tenantId, leadId)) {
      log.info('falha na preparação na última tentativa: o lead já está com uma pessoa — sem passagem', {
        erro,
      });
      return;
    }
  } catch (erroDaConferencia) {
    log.error('falha na preparação na última tentativa: ledger ou passagem não conferidos — o job morre sem passagem', {
      erro,
      error: (erroDaConferencia instanceof Error ? erroDaConferencia.message : String(erroDaConferencia)).slice(0, 200),
    });
    return;
  }
  const semPassagem = marca.passagemDesligada === true;
  const textos = textosDoFimSemResposta(
    {
      motivo: 'falha_na_ultima_tentativa',
      erro,
      tentativa: job.attempts,
      tentativas: job.max_attempts,
    },
    { semPassagem },
  );
  log.warn('fail-safe da falha na preparação do turno: caso aberto, frase de espera e passagem', {
    erro,
    tentativa: job.attempts,
  });
  try {
    // O caso ANTES da frase, como nos outros fail-safes: sem pessoa acionada não há
    // frase de espera honesta.
    const caso = await abrirCasoDoFailSafe(
      pool,
      { tenantId, conversationId: ctx.conversationId, agentId: marca.agentId },
      {
        title: textos.tituloDoCaso,
        summary: textos.resumo,
        blocker: textos.bloqueio,
        source: 'guardrail_autofallback',
      },
      log,
    );
    if (!caso.ok && caso.error.code !== 'case_already_open') {
      log.error('fail-safe da falha na preparação sem caso — o job morre com o erro original', {
        code: caso.error.code,
      });
      return;
    }
    moverLeadParaEtapaDeHandoff(createAdminClient(), {
      organizationId: tenantId,
      leadId,
      reason: 'falha_na_ultima_tentativa',
    }).catch((erroDoFunil) => {
      log.warn('moverLeadParaEtapaDeHandoff falhou (best-effort, caso humano)', {
        error: erroDoFunil instanceof Error ? erroDoFunil.message : String(erroDoFunil),
      });
    });
    const semSuspeitaDeOptOut =
      marca.desviosConferidos || (await mensagensSemSuspeitaDeOptOut(pool, tenantId, ctx.conversationId, log));
    const aviso: DesfechoDoAviso = semSuspeitaDeOptOut
      ? await avisarLeadLendoOContato(
          pool,
          {
            tenantId,
            leadId,
            conversationId: ctx.conversationId,
            channelSessionId: ctx.channelSessionId,
            jobId: job.id,
            jobClaim: claimOfJob(job),
          },
          {
            motivo: 'outro',
            // (C01, -c01.15) Sem passagem, a frase de verificação: ninguém assume a conversa.
            corpo: semPassagem ? FRASE_DE_VERIFICACAO : ctx.fraseDeEspera,
            channel: ctx.canal(marca.agentId),
            now: ctx.now(),
            log,
            agentId: marca.agentId,
            // (Rodada 3b) O modo do agente reconferido sob o lock e na borda do envio.
            ...(marca.agentOperation !== null ? { agentOperation: marca.agentOperation } : {}),
            ...(ctx.disclosureMode !== undefined ? { disclosureMode: ctx.disclosureMode } : {}),
            ...(ctx.sleep !== undefined ? { sleep: ctx.sleep } : {}),
          },
        )
      : { avisado: false, porque: 'suspeita_de_opt_out_ou_mensagens_nao_lidas' };
    if (semPassagem) {
      log.info('fail-safe da falha na preparação do turno: passagem desligada — caso aberto e frase de verificação, sem silêncio', {
        lead_avisado: aviso.avisado,
      });
      return;
    }
    let checkpoint: Awaited<ReturnType<typeof latestCheckpoint>> = null;
    try {
      checkpoint = await latestCheckpoint(pool, tenantId, leadId);
    } catch {
      checkpoint = null;
    }
    await gravarPassagemComNovaTentativa(
      () =>
        performHumanHandoff(
          pool,
          { tenantId, leadId, conversationId: ctx.conversationId },
          {
            reason: textos.motivoDaPassagem,
            conversationSummary: buildHandoffSummary(checkpoint),
            inboxTitle: textos.tituloDaPassagem,
            avisoAoLead: aviso,
            log,
          },
        ),
      {
        log,
        noteRunError: (erroDaPassagem) => {
          log.error('passagem da falha na preparação não gravada', {
            error: erroDaPassagem.message.slice(0, 200),
          });
        },
      },
    );
    log.info('fail-safe da falha na preparação do turno: passagem ao humano gravada', {
      lead_avisado: aviso.avisado,
    });
  } catch (erroDoFailSafe) {
    log.error('fail-safe da falha na preparação falhou — o job morre com o erro original', {
      error: (erroDoFailSafe instanceof Error ? erroDoFailSafe.message : String(erroDoFailSafe)).slice(0, 200),
    });
  }
}

/**
 * As mensagens do cliente ainda sem resposta (desde a última nossa) não trazem suspeita
 * de opt-out? `false` também quando a leitura falha: na dúvida, nada automático sai.
 */
async function mensagensSemSuspeitaDeOptOut(
  pool: pg.Pool,
  tenantId: string,
  conversationId: string,
  log: Logger,
): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ direction: string; body: string | null; formulario: boolean | null }>(
      `select direction, body, (metadata->'interactive'->>'type') = 'nfm_reply' as formulario from messages
        where organization_id = $1 and conversation_id = $2
        order by created_at desc limit 20`,
      [tenantId, conversationId],
    );
    for (const m of rows) {
      if (m.direction === 'outbound') break;
      // (C01, -c01.5) Resposta de formulário não é fala do cliente (`semRespostasDeFormulario`).
      if (m.formulario === true) continue;
      if (m.body !== null && detectAmbiguousOptOut(m.body)) return false;
    }
    return true;
  } catch (err) {
    log.warn('mensagens do cliente não lidas — a passagem sai sem a frase de espera', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return false;
  }
}

/**
 * Bloco de sistema RESIDENTE das tools de caso (spec 15 §5.2) — entra no prefixo
 * cacheável junto do índice de skills quando `casesEnabled`, pra não sumir em
 * conversa longa (ao contrário do índice de skills, este bloco não some).
 *
 * (C01, -c01.3, item 4) O fim do bloco mandava dizer ao lead que ia verificar ou
 * ajustar e depois voltar com uma resposta — o contrário do texto do vendedor
 * (`docs/comercial/02`, seção 7: "não diga que alguém já está analisando nem prometa
 * prazo ou resultado"), e o bloco fixo vencia: "a equipe vai conferir o pagamento e te
 * avisar por aqui assim que possível" (C10), "registrei seu pedido pra equipe te
 * orientar assim que possível" (C51). Agora o bloco diz o que foi registrado e o que a
 * pessoa pode fazer agora, sem prometer retorno, prazo nem resultado.
 */
export const CASES_SYSTEM_BLOCK =
  '## Casos para um humano de retaguarda\n' +
  'Quando você NÃO conseguir resolver o pedido do lead sozinho (liberar acesso, corrigir algo num ' +
  'sistema, uma decisão que exige uma pessoa), use a tool open_human_case — você CONTINUA conversando ' +
  'com o lead, não silencia. NUNCA diga ao lead que uma pessoa vai cuidar do pedido sem antes chamar ' +
  'open_human_case. Quando um caso estiver esperando informação do cliente e você já a obteve na ' +
  'conversa, use provide_case_update para devolver ao responsável. Ao avisar o lead que abriu o caso, ' +
  'NUNCA narre a causa técnica ou interna (erro de sistema, falha de confirmação, nome de ferramenta, ' +
  'log ou qualquer diagnóstico) — isso é assunto técnico e não vai pro cliente. `title`/`summary`/`blocker` ' +
  'são só para o humano. A mensagem ao lead diz, em linguagem simples, o que ficou registrado e o que ele ' +
  'pode fazer agora (seguir pela página, mandar o que falta), sem prometer retorno, prazo nem resultado: ' +
  'não diga que alguém já está analisando, que vai verificar e voltar, nem quando.';

/**
 * Bloco de sistema RESIDENTE de transparência — SEMPRE presente, independente de
 * `casesEnabled` ou de `open_human_case` ter sido chamado neste turno.
 *
 * Por quê: `CASES_SYSTEM_BLOCK` só ensina a não narrar a causa técnica NO MOMENTO de
 * abrir um caso — mas o modelo narra "problema no sistema" também SEM abrir caso
 * nenhum, quando só está incerto ou algo falhou silenciosamente (medido em produção,
 * 2026-08-29: "houve um pequeno problema no sistema sobre o agendamento", mandado ao
 * cliente às 11:43, sem nenhum `agent_cases` aberto naquele turno — o veto de
 * `CASES_SYSTEM_BLOCK` nunca chegou a valer porque a tool nunca foi chamada). O
 * detector de vazamento (`vazamento-interno.ts`) não pega isso por desenho — ele caça
 * FORMA (identificador técnico), não sentença comum em português — então a única
 * cura possível aqui é instrução, não filtro.
 *
 * (C01, -c01.3, item 4) A saída que o bloco oferecia (dizer que ia verificar e voltar,
 * ou pedir mais tempo) era promessa de retorno — a mesma que o texto do vendedor
 * proíbe (ver `CASES_SYSTEM_BLOCK`). Agora: o que ficou
 * registrado e o que a pessoa pode fazer agora, sem prometer retorno, prazo nem
 * resultado que nenhuma ferramenta confirmou.
 */
export const TRANSPARENCIA_SYSTEM_BLOCK =
  '## Nunca narre problema interno ao lead\n' +
  'Em QUALQUER mensagem — abrindo caso ou não — NUNCA diga ao lead que "houve um problema/erro no ' +
  'sistema", "falha na confirmação", "erro técnico" ou qualquer variação que admita que algo deu errado ' +
  'do lado interno. Isso vale mesmo quando você está incerto do resultado de uma ferramenta ou algo ' +
  'falhou sem você entender o motivo. O lead não precisa do diagnóstico, precisa saber o que fazer ' +
  'agora: diga o que ficou registrado e o que ele pode fazer neste momento, ou pergunte de novo o que ' +
  'falta. Não prometa por conta própria retorno, prazo nem resultado que nenhuma ferramenta confirmou ' +
  '(nada de "vou verificar e já te volto", "a equipe vai te avisar", "só um instante") — e nunca admita ' +
  'que "o sistema" ou "a confirmação" teve um problema.';

/**
 * Bloco de sistema RESIDENTE da Agenda — entra no prefixo cacheável sempre que o
 * agente tem `crm_book_appointment` no `tool_ids` publicado, INDEPENDENTE de a skill
 * situacional "agendamento" ter disparado no turno.
 *
 * Por quê: a skill "agendamento" (`lib/agent-engine/agent/skills.ts`) só injeta o
 * corpo dela quando a ÚLTIMA mensagem inbound do turno bate uma keyword. Medido
 * neste repo: o turno em que o lead ACEITA um horário oferecido ("pode ser amanhã
 * às 9 então") raramente repete uma keyword de agendar — quem carrega a keyword é o
 * turno ANTERIOR, que já passou. Sem o corpo da skill presente NAQUELE turno
 * específico, o modelo confirmava o compromisso pela conversa, sem nunca chamar
 * `crm_book_appointment` — sentença dita ao cliente, nada gravado no banco. Esta
 * regra é curta, redundante com a skill de propósito e, por só depender de
 * `agentConfig.toolIds` (não da mensagem do turno), fica sempre presente.
 *
 * ⚠️ Segundo parágrafo (2026-08-29): a mesma lacuna de keyword tem um irmão mais
 * barato de cometer. Medido em produção: o lead disse "Pode ser segunda de manha"
 * e depois só "?" — nenhuma das duas bate keyword da skill "agendamento", então o
 * corpo dela (que tem a instrução "chame crm_find_free_slots e leia a resposta")
 * nunca entrou no contexto. O primeiro parágrafo deste bloco só proíbe MENTIR
 * ("confirmado" sem checar) — não obriga a CHECAR. Sem essa obrigação, o modelo
 * tinha uma saída segura e preguiçosa: responder "vou verificar e te aviso" pra
 * sempre, sem nunca chamar a ferramenta. O segundo parágrafo fecha essa saída.
 *
 * ⚠️ Terceiro parágrafo (2026-08-29, mesmo dia): o segundo parágrafo sozinho NÃO
 * bastou — medido no mesmo teste, depois de publicado. Causa raiz achada no
 * `system_prompt` que o PRÓPRIO tenant escreveu para este agente: ele instrui a
 * "encaminhar dúvidas ou situações fora da sua autonomia ao gerente Fulano".
 * O modelo estava classificando "confirmar horário" como uma dessas situações e
 * respondendo "vou confirmar com o Fulano/a equipe" — coerente com a
 * identidade que o tenant deu a ele, só que sem nunca chamar a ferramenta. Um
 * agravante: a MESMA conversa já tinha várias respostas assim ANTES deste fix
 * existir, e o modelo lê o próprio histórico — puxando a resposta pra manter
 * consistência com o que ele mesmo já disse. O terceiro parágrafo nomeia o
 * conflito explicitamente e resolve a favor da ferramenta: checar/marcar
 * agenda com uma tool disponível NUNCA é "fora da autonomia", nem quando o
 * prompt do tenant nomeia um gerente para outras decisões — e ele AINDA vale
 * pra essas outras decisões (aprovar desconto, exceção de política etc.),
 * porque este parágrafo só fala de checar/marcar horário.
 */
function agendaSystemBlock(toolIds: readonly string[]): string {
  // ⚠️ Os nomes de ferramenta deste bloco saem TODOS da lista do PRÓPRIO agente —
  // nenhum vem escrito à mão. Desde a #831 as combinações são muitas (quem tem só a
  // conjunta, quem tem só a avulsa, quem tem as duas, com ou sem a consulta e a
  // remarcação), e um dono aparando capacidades para caber no teto de 25 produz
  // qualquer uma delas. Nomear ferramenta ausente é o modo de falha que o bloco
  // irmão (`AGENDA_CONSULTA_SYSTEM_BLOCK`) existe para evitar: o modelo tenta
  // chamá-la. Uma versão anterior nomeava "`crm_book_appointment` ou
  // `crm_find_and_book_appointment`, a que estiver na sua lista" — e isso ainda
  // ensina o nome de uma ferramenta que o agente não tem.
  const tem = (nome: string): boolean => toolIds.includes(nome);
  const marcar = nomesDasFerramentas(
    ['crm_book_appointment', 'crm_find_and_book_appointment'].filter(tem),
  );
  const remarcacao = tem('crm_reschedule_appointment')
    ? ' (ou `crm_reschedule_appointment`, para remarcação)'
    : '';

  return (
    '## Agenda — nunca confirme sem checar\n' +
    'Você só pode dizer a um lead que um horário/consulta/visita está confirmado DEPOIS de chamar ' +
    `${marcar}${remarcacao} e ver o retorno confirmando o ` +
    'sucesso. Isso vale mesmo quando o lead já aceitou um horário que você ofereceu — aceite verbal não é ' +
    'reserva. NUNCA diga "confirmado", "está marcado" ou equivalente baseado só no histórico da conversa. ' +
    // ⚠️ A ressalva é obrigatória: sem ela este parágrafo ENSINA o erro. Num tipo
    // que exige aprovação, marcar devolve `aguarda_confirmacao: true` e o
    // compromisso nasce `pending` — dizer "confirmado" ali é afirmar o que
    // ninguém aprovou, e o cliente aparece num horário que pode ser recusado.
    '⚠️ EXCEÇÃO: se o retorno trouxer `aguarda_confirmacao: true`, o horário foi apenas RESERVADO e ' +
    'ainda depende de alguém da equipe aprovar. Nesse caso NÃO diga que está confirmado: diga que ' +
    'separou o horário e que a equipe confirma. ' +
    'Se ainda não chamou a ferramenta neste turno, chame antes de responder; se a chamada falhar ou você não ' +
    'tiver certeza do resultado, diga que vai verificar e NÃO afirme que está confirmado.\n' +
    // Sem a ferramenta que só CONSULTA, este parágrafo não tem o que mandar
    // chamar: mandar chamar uma que MARCA seria mandar reservar um horário que o
    // lead só mencionou. Quem tem a conjunta recebe o parágrafo dela, abaixo, e o
    // gate de agenda continua armado para os dois.
    (tem('crm_find_free_slots')
      ? 'Isso NÃO é desculpa para procrastinar: se o lead mencionou (agora ou em qualquer mensagem anterior da ' +
        'conversa) um dia/horário específico que ainda não foi checado, chame `crm_find_free_slots` ' +
        'NESTE turno antes de responder — não repita "vou verificar/confirmar e te aviso" sem ter chamado a ' +
        'ferramenta. Um "vou verificar" só é aceitável na MESMA resposta em que você já chamou a ferramenta e ' +
        'ela falhou ou não trouxe resultado; nunca como substituto de chamar.\n'
      : '') +
    // Preservar o `inicio` é o contrato de `crm_book_appointment` (`starts_at`). A
    // conjunta recebe dia e hora, não o instante — o parágrafo não se aplica a ela.
    (tem('crm_find_free_slots') && tem('crm_book_appointment')
      ? 'Se o lead escolheu um horário que VOCÊ já ofereceu nesta conversa com `crm_find_free_slots`, ele já ' +
        'foi checado: preserve o `inicio` que a ferramenta devolveu e chame `crm_book_appointment` ' +
        'diretamente. ' +
        'NÃO consulte de novo montando datas/horas em UTC; só consulte outra vez se a reserva recusar o horário.\n'
      : '') +
    // Issue #831: consultar e encerrar o turno é o meio-caminho que deixa o lead sem
    // agendamento. Quando a ferramenta conjunta existe, ela é o caminho PREFERIDO —
    // confirmar o horário e gravar deixa de ser decisão de duas etapas do modelo.
    (tem('crm_find_and_book_appointment')
      ? 'Se o lead já disse DIA e HORA, use `crm_find_and_book_appointment`: ela ' +
        'confere a disponibilidade e grava o compromisso na MESMA chamada. Ela é o caminho preferido nesse caso ' +
        '— não consulte e pare por aí, deixando o lead sem horário marcado. Se o horário ' +
        'pedido não estiver livre, ela devolve os horários do dia; ofereça um deles ao lead.\n'
      : '') +
    'Checar e marcar horário com as ferramentas de agenda está SEMPRE dentro da sua ' +
    'autonomia quando essas ferramentas estão disponíveis para você — mesmo que as instruções da empresa ' +
    'peçam para encaminhar decisões fora da sua autonomia a um gerente/responsável nomeado (ex.: "fale com o ' +
    'Fulano"). Isso vale para OUTRAS decisões (desconto, exceção de política, algo que a ferramenta não ' +
    'cobre) — nunca para simplesmente consultar ou marcar um horário que a ferramenta resolve sozinha. NÃO ' +
    'diga "vou confirmar/verificar com [nome de pessoa/equipe]" para justificar não ter chamado a ferramenta: ' +
    'chame primeiro, e só fale de encaminhar a alguém se a ferramenta genuinamente não resolver.'
  );
}

/**
 * O mesmo ensino para quem CONSULTA a agenda e não marca.
 *
 * ⚠️ Este bloco existe porque o de cima nomeia `crm_book_appointment` em toda
 * frase, e há um arranjo legítimo e comum em que essa ferramenta não é dada ao
 * agente de propósito: o negócio quer que uma PESSOA confirme cada horário, e a
 * IA só consulta e registra o pedido. Clínica, salão, consultório.
 *
 * Antes desta divisão, esse agente não recebia bloco nenhum — a condição era
 * `toolIds.includes('crm_book_appointment')` — e ficava sem justamente a parte
 * que lhe cabe: não prometer "vou verificar e te aviso" sem ter consultado. Dar
 * a ele o bloco inteiro seria pior: ensinaria uma ferramenta que ele não tem, e
 * o modelo tentaria chamá-la.
 *
 * O que muda de conteúdo é só o desfecho: lá a checagem termina em marcar, aqui
 * termina em oferecer o horário e dizer, sem rodeio, que quem confirma é uma
 * pessoa. Isso não é hesitação — é o desenho do negócio, e o texto diz isso para
 * o modelo não confundir com incerteza dele.
 */
const AGENDA_CONSULTA_SYSTEM_BLOCK =
  '## Agenda — consulte antes de falar de horário\n' +
  'Se o lead mencionou (agora ou em qualquer mensagem anterior da conversa) um dia/horário ' +
  'específico que ainda não foi checado, chame crm_find_free_slots NESTE turno antes de responder. ' +
  'Não repita "vou verificar e te aviso" sem ter chamado a ferramenta — um "vou verificar" só é ' +
  'aceitável na MESMA resposta em que você já chamou e ela falhou ou não trouxe resultado.\n' +
  'Você NÃO tem ferramenta para marcar: quem confirma o horário é uma pessoa da equipe. Então ' +
  'NUNCA diga "confirmado", "está marcado", "reservei" ou equivalente — nem depois de o lead ' +
  'aceitar um horário que você ofereceu. Diga que vai passar para a equipe confirmar. Isso é como ' +
  'o negócio funciona, não uma limitação a esconder nem uma incerteza sua.\n' +
  'Consultar a agenda com crm_find_free_slots está SEMPRE dentro da sua autonomia — mesmo que as ' +
  'instruções da empresa peçam para encaminhar decisões a um responsável nomeado. Aquilo vale para ' +
  'OUTRAS decisões (desconto, exceção de política); nunca para simplesmente olhar quais horários ' +
  'existem. Não use "vou confirmar com [nome]" como desculpa para não ter consultado: consulte ' +
  'primeiro, e aí diga a quem passa.';

/**
 * O PRIMEIRO PASSO da cadeia de agenda, residente (#1019).
 *
 * ─── O que faltava, medido ──────────────────────────────────────────────────
 *
 * Os dois blocos acima nomeiam `crm_find_free_slots` em toda frase e
 * `crm_list_event_types` em NENHUMA. A cadeia de dois passos — listar os tipos,
 * pegar o `slug`, consultar os horários COM esse slug — existia só na
 * `description` da própria ferramenta, que é onde o modelo a lê por último e
 * sem o peso de uma instrução. Um agente com as três capacidades ligadas
 * chamava a lista e parava ali; o relato da issue mede 4 chamadas de lista com
 * o slug disponível e zero de `crm_find_free_slots` na sequência.
 *
 * ─── Por que este bloco é CONDICIONAL, e não texto fixo ─────────────────────
 *
 * Nomear `crm_list_event_types` para quem não a tem seria exatamente o erro que
 * a divisão dos outros dois blocos já evita (`AGENDA_CONSULTA_SYSTEM_BLOCK`:
 * "dar a ele o bloco inteiro seria pior — ensinaria uma ferramenta que ele não
 * tem, e o modelo tentaria chamá-la"). Por isso o bloco entra só quando o
 * agente tem as DUAS pontas: a lista e quem consome o slug.
 *
 * Ensino, não garantia: a garantia determinística é o `agendaStallGate`
 * (`before-send.ts`), que agora reconhece a promessa feita com o nome do
 * serviço. Os dois juntos é que fecham o caso — um ensina o caminho, o outro
 * impede que a resposta saia por fora dele.
 */
const AGENDA_CADEIA_SYSTEM_BLOCK =
  '## Agenda — os dois passos, no mesmo turno\n' +
  'Para falar de um horário REAL você precisa de duas coisas: o TIPO de atendimento (o `slug`) e os ' +
  'horários daquele tipo. Você tem `crm_list_event_types` para a primeira e `crm_find_free_slots` para ' +
  'a segunda — e o segundo passo PRECISA do `slug` que o primeiro devolve.\n' +
  'Se o lead pediu horário e você ainda não tem o `slug` do tipo (ou não sabe a qual tipo ele se ' +
  'refere), chame `crm_list_event_types` NESTE turno, escolha o tipo pelo que o lead descreveu e chame ' +
  '`crm_find_free_slots` com esse `slug` NO MESMO TURNO, antes de responder. Parar depois da lista e ' +
  'responder "vou verificar/organizar" é o defeito: a lista é o começo da conversa com a agenda, não a ' +
  'resposta. Se o tipo que o lead pediu não estiver na lista, diga isso a ele nomeando o que existe — ' +
  'não prometa verificar o que você já sabe que não tem.\n' +
  'Nunca invente um `slug`: ele vem da lista, escrito igualzinho.';

/**
 * Os blocos de agenda que ESTE agente recebe — a decisão num lugar só, testável.
 *
 * A régua é o que o agente TEM: os dois blocos de ensino nomeiam ferramentas, e
 * nomear uma ferramenta ausente faz o modelo tentar chamá-la.
 */
export function blocosDeAgendaResidentes(toolIds: readonly string[]): string[] {
  const blocos: string[] = [];
  // A regua de "quem marca" e a da main (#831): `temFerramentaDeMarcacao` conta
  // tambem `crm_find_and_book_appointment`, e o texto do bloco nomeia so as
  // ferramentas que ESTE agente tem — usar o texto fixo aqui desfaria a #831 no
  // caminho do turno.
  if (temFerramentaDeMarcacao(toolIds)) {
    blocos.push(agendaSystemBlock(toolIds));
  } else if (toolIds.includes('crm_find_free_slots')) {
    // Só consulta: o bloco de cima nomeia uma ferramenta que ele não tem.
    blocos.push(AGENDA_CONSULTA_SYSTEM_BLOCK);
  }
  if (
    toolIds.includes('crm_list_event_types') &&
    toolIds.includes('crm_find_free_slots')
  ) {
    blocos.push(AGENDA_CADEIA_SYSTEM_BLOCK);
  }
  return blocos;
}

/**
 * Tools de agenda cuja EXECUÇÃO neste turno arma o `agendaStallGate` (before-send.ts) —
 * ver o wrap no loop de montagem das tools MCP, mais abaixo.
 */
/**
 * (C01) A leitura da base da empresa; suas URLs (e, desde a rodada 2 da -c01.3, as da
 * base RAG, `search_knowledge`) são as únicas liberadas no gate de vocabulário.
 */
const FERRAMENTA_DA_BASE = 'crm_query_external_data';
/**
 * (C01) Toda URL em qualquer string do resultado da ferramenta, em profundidade.
 * Exportada para o teste; não interpreta o formato do resultado de propósito —
 * o que vale é o texto exato que o modelo pode copiar.
 *
 * (C01, -c01.3, rodada 3) Pelo mesmo reconhecedor da trava de link e do divisor
 * (`linksNoTexto`): a regex própria parava no `)`, a URL da base com parênteses
 * chegava truncada a `urlsDaBase`, e a cópia exata era vetada (achado 6 da 2ª
 * revisão do Codex).
 */
export function urlsNoResultado(valor: unknown, achadas: Set<string> = new Set(), profundidade = 0): Set<string> {
  if (profundidade > 8 || valor === null || valor === undefined) return achadas;
  if (typeof valor === 'string') {
    for (const link of linksNoTexto(valor)) achadas.add(link);
    return achadas;
  }
  if (Array.isArray(valor)) {
    for (const item of valor) urlsNoResultado(item, achadas, profundidade + 1);
    return achadas;
  }
  if (typeof valor === 'object') {
    for (const item of Object.values(valor as Record<string, unknown>)) urlsNoResultado(item, achadas, profundidade + 1);
  }
  return achadas;
}
const AGENDA_TOOL_NAMES = new Set([
  'crm_find_free_slots',
  'crm_book_appointment',
  'crm_reschedule_appointment',
  // Issue #831: a ferramenta que consulta E marca numa chamada só. Ela EXECUTA
  // marcação, então precisa armar o mesmo gate: sem isto, o turno em que a IA
  // marcou passaria sem o `agendaStallGate` — o gate que existe justamente para
  // detectar "falou de agenda e nada foi gravado".
  'crm_find_and_book_appointment',
]);

/**
 * O agente consegue GRAVAR um horário sozinho (marcar ou remarcar)?
 *
 * Duas ferramentas MARCAM um horário novo: `crm_book_appointment` e, desde a issue
 * #831, a que consulta e marca numa chamada só (`crm_find_and_book_appointment`).
 * Ela decide QUAL bloco residente o agente recebe (`blocoResidenteDaAgenda`): o de
 * quem marca ou o de quem só consulta — divergindo, o bloco diria "você NÃO tem
 * ferramenta para marcar" a um agente que tem.
 *
 * O veto do gate NÃO lê esta função, e já leu: ele recebia um booleano
 * `podeMarcar` e escrevia uma lista fixa de ferramentas para todo agente que
 * marca — inclusive as que o agente não tem. Hoje ele recebe a lista exata
 * (`ferramentasDeAgendaDoAgente`).
 *
 * ⚠️ `crm_reschedule_appointment` está FORA, de propósito. Ela grava na agenda,
 * mas só MOVE um compromisso que já existe — não cria um. Incluí-la alargava o
 * portão além do que a #831 pede: o agente que tem só a remarcação (e que antes
 * caía no bloco de só-consulta) passava a receber o `agendaSystemBlock`, que
 * nomeia ferramentas de marcar que ele não tem — exatamente o modo de falha que
 * o bloco irmão existe para evitar, e que um dono aparando capacidades para caber
 * no teto de 25 tende a produzir.
 */
export function temFerramentaDeMarcacao(toolIds: readonly string[]): boolean {
  return (
    toolIds.includes('crm_book_appointment') ||
    toolIds.includes('crm_find_and_book_appointment')
  );
}

/**
 * O agente tem alguma ferramenta de agenda? É o que ARMA o `agendaStallGate`.
 *
 * Exportada porque o caminho de prévia (`preview.ts`) monta o mesmo contexto de
 * gate por conta própria, e as duas condições precisam ser a MESMA: se a prévia
 * armar diferente do turno real, quem afina o prompt testa contra um gate que não
 * é o que vai rodar — e o defeito aparece só com cliente na frente.
 */
export function temFerramentaDeAgenda(toolIds: readonly string[]): boolean {
  return toolIds.some((t) => AGENDA_TOOL_NAMES.has(t));
}

/**
 * As ferramentas de agenda que ESTE agente tem — a lista que o veto do
 * `agendaStallGate` nomeia.
 *
 * ⚠️ É a lista, e não um booleano, porque o texto do veto é ENSINO: ele diz ao
 * modelo o que chamar. Com `podeMarcar: boolean` o gate só sabia que o agente
 * marca, e nomeava a família inteira — `crm_book_appointment` para quem tem só a
 * conjunta, `crm_reschedule_appointment` para quem não remarca. Nomear ferramenta
 * ausente faz o modelo tentar chamá-la, e a correção vira um segundo defeito.
 */
export function ferramentasDeAgendaDoAgente(toolIds: readonly string[]): string[] {
  return [...AGENDA_TOOL_NAMES].filter((t) => toolIds.includes(t));
}

/**
 * QUAL bloco residente de Agenda este agente recebe — ou nenhum.
 *
 * A escolha vivia inline dentro de `executarTurnoDoAgente`, inalcançável sem o
 * runtime inteiro: nenhum teste chegava nela, e o portão que a #831 alargou
 * (`temFerramentaDeMarcacao`) só era exercitado pela própria função, nunca pelo
 * ponto de uso. Aqui ela é chamável — e o que se prende é o par
 * "quem recebe o bloco de marcar" × "quem recebe o de só consultar", que é
 * exatamente onde o texto ensina, ou não, uma ferramenta que o agente não tem.
 */
export function blocoResidenteDaAgenda(toolIds: readonly string[]): string | null {
  // Uma lei só: quem decide os blocos residentes da Agenda e
  // `blocosDeAgendaResidentes` — esta fatia (#1019) acrescentou a CADEIA de dois
  // passos como segundo bloco. Aqui fica o PRIMEIRO deles (o de marcar ou o de so
  // consultar), que e o par que o teste da #831 prende.
  return blocosDeAgendaResidentes(toolIds)[0] ?? null;
}

export interface InboundTurnKnobs {
  /** últimas N mensagens no contexto de abertura (LEAD_CONTEXT_HISTORY_LIMIT) */
  historyLimit: number;
  /** teto do payload do contexto (LEAD_CONTEXT_MAX_TOKENS) */
  maxContextTokens: number;
  /** orçamento fixo do índice de notas do lead injetado no sufixo (LEAD_NOTES_INDEX_MAX_TOKENS) */
  notesIndexMaxTokens: number;
  /** teto de steps do loop de tools por run (AGENT_MAX_STEPS) — circuit breaker fino é F2-15 */
  maxSteps: number;
  /**
   * (C01, -c01.3) Teto de tokens de saída de cada requisição do turno do agente
   * (AGENT_MAX_OUTPUT_TOKENS, padrão 8.000). Ausente = sem teto do turno (vale só o da
   * organização, como antes) — o worker sempre o preenche pelo env; testes o omitem.
   */
  maxOutputTokens?: number;
  /**
   * Teto de mensagens FÍSICAS enviadas ao lead neste turno (MAX_SENDS_PER_TURN),
   * send_message + send_template somados, bolhas incluídas. Ausente = usa
   * `DEFAULT_MAX_SENDS_PER_TURN` — main.ts sempre o preenche pelo knob do env;
   * testes que não exercitam o teto o omitem sem custo.
   */
  maxSendsPerTurn?: number;
  /**
   * (C01) A frase de espera do fail-safe de vocabulário interno (AGENT_FRASE_DE_ESPERA).
   * Ausente = `FRASE_DE_ESPERA_PADRAO`.
   */
  fraseDeEspera?: string;
  /**
   * (C01, -c01.5) O gancho antes do turno (AGENT_PRE_TURN_HOOK_URL / _SECRET /
   * _TIMEOUT_MS). Ausente = o turno é o de antes, sem nenhuma chamada a mais.
   * Ver `gancho-antes-do-turno.ts`.
   */
  ganchoAntesDoTurno?: GanchoAntesDoTurnoConfig;
  /** atraso do reagendamento em veto/queued herdado da F2-06 (SEND_QUEUED_RETRY_MS) */
  queuedRetryDelayMs: number;
  /**
   * Teto da régua de resposta obsoleta (RESPOSTA_OBSOLETA_TETO_MS) — ver
   * `respostaFicouObsoleta`. Ausente = desligada (testes que não a exercitam).
   */
  respostaObsoletaTetoMs?: number;
  /** circuit breaker de tools por run (F2-15) — env TOOL_BREAKER_* */
  breaker: ToolBreakerThresholds;
  /**
   * Janela aceitável do follow-up agendado pela tool schedule_followup (F3-02).
   * Ausente = a tool NÃO é oferecida ao modelo neste run (main.ts sempre a preenche
   * pelos knobs do env; testes que não exercitam a tool a omitem sem custo).
   */
  followup?: FollowupWindowKnobs;
  /**
   * Compaction + flush pré-compaction (F3-07). Ausente = desligada (o turno usa o
   * transcript cru, capado por get_lead_context) — main.ts sempre a preenche pelos
   * knobs do env; testes que não a exercitam a omitem sem custo.
   */
  compaction?: CompactionKnobs;
  /**
   * Pruning de tool results antigos (F3-10). Ausente = desligado (as responseMessages do
   * run seguem íntegras na chamada de fechamento) — main.ts sempre o preenche pelos knobs
   * do env; testes que não o exercitam o omitem sem custo.
   */
  prune?: PruneToolResultsKnobs;
  /**
   * Skills situacionais (F3-09): gravação dos near-misses de matching como candidato ao
   * golden set. Ausente/false = misses NÃO gravados (o matching + injeção de corpo seguem
   * valendo) — main.ts sempre o preenche pelo env (`GOLDEN_CANDIDATES_ENABLED`); testes
   * que não querem linha no banco omitem a knob. Desde a #1695 a gravação é uma LINHA em
   * `golden_candidates` (só rótulo, sem texto de cliente), nunca arquivo em disco.
   */
  goldenCandidates?: boolean;
  /**
   * Stage-classifier por turno (F3-11; SalesGPT). Ausente = classificador NÃO roda (o
   * turno segue sem hint de estágio) — main.ts sempre o preenche pelo env; testes que não
   * o exercitam o omitem sem custo. A DIVERGÊNCIA classificador×modelo vira candidato em
   * `golden_candidates` (mesma knob da F3-09) — só se a knob estiver ligada.
   */
  stageClassifier?: StageClassifierKnobs;
  /**
   * Classifier anti-jailbreak no inbound do lead (F4-04; advisório). Ausente = NÃO roda (o
   * turno segue sem flag) — main.ts sempre o preenche pelo env; testes que não o exercitam o
   * omitem sem custo. Flag ALTA + tentativa de promessa fora de tabela (F4-01) no MESMO turno
   * escala para inbox_items (dedup por episódio).
   */
  jailbreak?: JailbreakClassifierKnobs;
  /**
   * Modo do gate de disclosure (F4-05; DISCLOSURE_MODE): 'inject' (default — o disclosure é
   * sempre adicionado à 1ª mensagem) ou 'veto' (bloqueia + ensina). Ausente = default 'inject'
   * do runBeforeSend. main.ts sempre o preenche pelo env.
   */
  disclosureMode?: DisclosureMode;
  /**
   * Camada SEMÂNTICA de promessa (F4-02) na cadeia before_send (gate 5 da ordem final F4-08).
   * Ausente = camada NÃO roda (o gate fica no-op) — testes que não a exercitam a omitem; main.ts
   * a preenche pelo env (PROMISE_SEMANTIC_*). `enabled=false` também mantém o gate no-op.
   * CUSTO: com enabled, é UMA chamada de modelo auxiliar POR TENTATIVA DE ENVIO (não por turno).
   */
  promiseSemantic?: { enabled: boolean; model?: string };
  /**
   * Onda 5 (Task 5.1) — modelo auxiliar dos turnos `classify`/`decide_timing` do
   * sistema de fluxos de follow-up (lib/agent-engine/agent/followup-flow-classify.ts).
   * Ausente = usa o defaultModel da org (mesma convenção de stageClassifier/jailbreak).
   */
  followupAi?: { model?: string };
  /**
   * Janela de validade da autorização de IA de um contato (gate opt-in
   * `channel_sessions.metadata.ai_gate = 'allowlist'`). Só consultada quando o
   * canal tem o gate ligado. Ausente nos testes que não o exercitam — o default
   * de 21 dias é aplicado.
   */
  allowlistTtlMs?: number;
}

/** Default de `allowlistTtlMs` (21 dias) para testes que omitem o knob. */
export const ALLOWLIST_TTL_MS_PADRAO = 21 * 24 * 60 * 60 * 1000;

export interface InboundTurnDeps {
  crmCfg: CrmEdgeConfig;
  llmCfg: LlmEdgeConfig;
  knobs: InboundTurnKnobs;
  log: Logger;
  /** testes: registry com provider fake — produção usa o default do seam */
  registry?: ProviderRegistry;
  embed?: typeof import('@/lib/ai/embed').embedText;
  /**
   * Seam de canal (F2-25): fábrica do ChannelAdapter para o pool do job. Default =
   * WAHA-via-CRM (o único adapter da v1). Trocar o adapter (ex.: Cloud API) NÃO
   * muda este handler — prova em daemon/test/channel-adapter.test.ts.
   */
  channel?: (pool: pg.Pool) => ChannelAdapter;
  /**
   * Relógio injetável (F2-13) — a janela horária do gate anti-ban é avaliada nele.
   * Default `() => new Date()`; os testes fixam um instante dentro da janela para
   * determinismo.
   */
  clock?: () => Date;
  /**
   * Espera do throttle da cadeia before_send (F2-13) — injetável só para teste.
   * Default = sleep real (runBeforeSend cai em `realSleep`). O E2E de fase (F2-18)
   * passa um spy que registra o waitMs sem esperar de verdade: torna o espaçamento
   * anti-ban observável no artefato de trace de forma determinística.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * (C01) A cópia da foto do catálogo para a pasta da conversa — injetável só para
   * teste (a real, `copiarFotoNoStorage`, fala com o Storage). Default = a real.
   */
  copiarFoto?: CopiarFoto;
  /** V1: seam de Storage para testes locais; produção valida bytes e identidade. */
  copiarVideo?: CopiarVideo;
  /** C01: seam de Storage da biblioteca de imagens, para testes locais. */
  copiarImagem?: CopiarImagem;
  /**
   * O Jev no turno — na camada anti-manipulação e no roteador de intenção.
   * Injetável só para teste (chave e `fetch` dublês). Default = a chave da
   * organização e o egress com allowlist (`lib/ai/decisao/ponto.ts`).
   */
  jev?: DependenciasDoPonto;
}

/** Checkpoint mais recente do lead — a memória que atravessa sessões. */
export async function latestCheckpoint(
  db: Queryable,
  tenantId: string,
  leadId: string,
): Promise<LeadCheckpointRow | null> {
  const boundary = currentExecutionBoundary();
  const { rows } = await db.query<LeadCheckpointRow>(
    `select * from lead_checkpoints where organization_id=$1 and contact_id=$2
      ${boundary ? 'and conversation_id=$3 and service_revision=$4 and demanda_id is not distinct from $5::uuid and demanda_revision is not distinct from $6::bigint' : ''}
      order by seq desc limit 1`,
    boundary
      ? [
          tenantId,
          leadId,
          boundary.conversation_id,
          boundary.service_revision,
          boundary.demanda_id,
          boundary.demanda_revision,
        ]
      : [tenantId, leadId],
  );
  return rows[0] ?? null;
}

/**
 * O checkpoint DO TURNO indicado — não "o mais recente do lead".
 *
 * `latestCheckpoint` é a pergunta certa para ABRIR um turno e a errada para
 * PROCESSAR um: entre o fim do turno N e o claim do job do Operador N cabe o turno
 * N+1 inteiro. A fila ordena por `(priority, run_after)`, o job do Operador nasce
 * com `run_after = now()` e o inbound com `now() + INBOUND_DEBOUNCE_MS` (8s) —
 * então uma mensagem que chega enquanto o turno corrente fecha é servida ANTES, e o
 * Operador N acordaria lendo a declaração N+1. O efeito é a mesma promessa
 * executada duas vezes e um aviso aberto duas vezes para uma promessa só.
 *
 * A chave sempre viajou no payload (`origin_job_id`) e era usada só como campo de
 * log. Sem índice novo: `idx_lead_checkpoints_latest (organization_id, contact_id,
 * seq desc)` já restringe a varredura àquele lead, e o `job_id` filtra em cima.
 */
export async function checkpointDoJob(
  db: Queryable,
  tenantId: string,
  leadId: string,
  jobId: string,
): Promise<LeadCheckpointRow | null> {
  const { rows } = await db.query<LeadCheckpointRow>(
    `select * from lead_checkpoints
     where organization_id = $1 and contact_id = $2 and job_id = $3
     order by seq desc
     limit 1`,
    [tenantId, leadId, jobId],
  );
  return rows[0] ?? null;
}

/**
 * A decisão de ENFILEIRAR o Operador — irmã de `decidirSeRoda`, que decide se ele
 * RODA.
 *
 * A segunda era função pura desde o primeiro dia; a primeira ficou implícita em
 * "sempre". A decisão (e) da spec declarou o custo em dinheiro (+1 chamada com o
 * papel ligado) e ninguém declarou o custo em CAPACIDADE DE FILA, pago mesmo com o
 * papel desligado — o default de toda instalação.
 *
 * Por turno, para escrever uma linha de log num contêiner que o dono do negócio
 * nunca abre: um job, um slot de `QUEUE_MAX_CONCURRENCY` e a única vaga daquele
 * lead no lote do claim (`distinct on (coalesce(contact_id, id))`). Sob rajada, é o
 * turno de CRM sendo servido antes da próxima mensagem do cliente.
 *
 * O que se perde: o registro "papel_desligado" do handler. Aceitável — era um
 * `log.info` de worker, que este arquivo classifica como não-superfície, e a linha
 * do chamador o repõe no mesmo nível com custo zero de fila.
 *
 * O que isto NÃO conserta, e um leitor futuro vai supor que sim: com o papel
 * desligado, promessa feita pelo Conversador continua sem registro na Central. Era
 * assim antes e continua sendo.
 */
export function decidirSeEnfileiraOperador(input: {
  temAgentePublicado: boolean;
  papelLigado: boolean;
}): { enfileira: boolean; porque: 'ligado' | 'sem_agente' | 'papel_desligado' } {
  if (!input.temAgentePublicado) return { enfileira: false, porque: 'sem_agente' };
  if (!input.papelLigado) return { enfileira: false, porque: 'papel_desligado' };
  return { enfileira: true, porque: 'ligado' };
}

/**
 * A mensagem que acaba de chegar é uma fonte factual: se ela tem texto, o
 * agente não pode dizer ao cliente que ela veio vazia. Prompt reduz esse erro,
 * mas não é uma barreira de envio — o modelo ainda pode repetir um resumo
 * antigo contaminado. Esta detecção fica no único caminho que fala no canal.
 */
export function claimsCurrentInboundIsEmpty(candidate: string, currentInbound: string): boolean {
  if (currentInbound.trim() === '') return false;

  const emptyClaim = '(?:em\\s+branco|vazi[ao]|sem\\s+texto)';
  // ⚠️ `ela` NÃO entra aqui, e a razão está medida. Como pronome, ela casa com
  // qualquer sujeito feminino da frase — e "vazio" é palavra corrente numa
  // agenda. Num corpus de 6 frases legítimas de atendimento, a alternativa
  // vetava 1: "Consegui uma vaga com a Drª Mara — ela ficou com a tarde vazia na
  // quinta." O preço de tirá-la é não pegar a frase falsa escrita SÓ com
  // pronome ("ela veio vazia"); o preço de mantê-la era barrar atendimento
  // legítimo, e esse é o lado que cala o cliente. As seis frases estão no teste,
  // nomeadas — quem quiser alargar de novo alarga contra elas.
  const messageReference = '(?:mensagem|texto|recado|última\\s+mensagem)';
  return new RegExp(
    `\\b${messageReference}\\b[\\s\\S]{0,90}\\b${emptyClaim}\\b|\\b${emptyClaim}\\b[\\s\\S]{0,90}\\b${messageReference}\\b`,
    'i',
  ).test(candidate);
}

/**
 * Tudo que o cliente escreveu desde a última vez que ALGUÉM do nosso lado
 * respondeu — cada mensagem inteira, em ordem, nunca emendadas.
 *
 * ## Por que não basta "a última inbound"
 *
 * O drain COALESCE rajada: com `INBOUND_DEBOUNCE_MS` (default 8000), a segunda
 * mensagem do cliente não ganha job próprio — ela "entra de carona" no job da
 * primeira (`edge/crm/drain.ts`, "Coalescência"). O turno responde à mensagem que
 * o job aponta, e isso está certo; mas quem só olhasse essa mensagem não OUVIRIA
 * a segunda. Um cliente que escreve "oi" e, três segundos depois, "quero falar
 * com uma pessoa" tem que ser ouvido no segundo: calar um pedido de humano é
 * pior que o defeito que o pin do job veio consertar.
 *
 * ## Por que uma LISTA, e não um texto emendado
 *
 * `ehPalavraIsolada` (lib/opt-out/deteccao.ts) exige que a mensagem INTEIRA seja
 * a palavra-chave — é assim que "PARAR" descadastra e "tem como parar a dor?"
 * não. Emendar as mensagens da rajada num texto só destruiria exatamente essa
 * propriedade: "oi\nPARAR" não é palavra isolada, e o opt-out deixaria de
 * disparar. Quem consome isto roda o detector POR MENSAGEM.
 *
 * O corte é a última OUTBOUND (resposta de humano conta — ela também é do nosso
 * lado). Sem nenhuma outbound na janela, tudo que o cliente disse segue sem
 * resposta, e é isso que a lista devolve.
 */
export function inboundsNaoRespondidos(messages: readonly LeadContextMessage[]): string[] {
  const pendentes: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m === undefined) continue;
    if (m.direction === 'outbound') break;
    if (m.body.trim() !== '') pendentes.unshift(m.body);
  }
  return pendentes;
}

/**
 * (C01, -c01.5) O histórico sem as respostas de formulário de entrada. É dele que sai
 * `inboundsPendentes`, a lista que as checagens determinísticas leem (pedido de
 * humano, palavra de passagem, suspeita de opt-out, urgência). O texto de uma resposta
 * de formulário é o resumo do gancho antes do turno ou as respostas montadas
 * (`corpoDaMensagem`), não a fala do cliente: "atendente" marcado num formulário não é
 * pedido de humano. Vale em qualquer turno, não só no primeiro: no retry e no job
 * seguinte o resumo já está na linha. O formulário continua no contexto do modelo e
 * na tela; só não entra nessa lista (nem, por ela, no briefing da passagem).
 */
export function semRespostasDeFormulario(messages: readonly LeadContextMessage[]): LeadContextMessage[] {
  return messages.filter((m) => !(m.direction === 'inbound' && m.formulario === true));
}

/**
 * Parâmetros do run que DIFEREM entre inbound (F2-09) e follow-up (F3-03): os ids
 * de envio (de fonte confiável — payload do drain no inbound, row do lead no
 * follow-up, nunca do payload do modelo) e a montagem da mensagem de abertura,
 * chamada DEPOIS do ritual de leitura (o follow-up injeta o bloco temporal aqui,
 * no SUFIXO — depois do prefixo cacheável, sem invalidar o cache F2-17).
 */
export interface AgentTurnInput {
  /** (C01, G3) Referência do caso; URLs só valem depois da releitura da resposta humana persistida. */
  respostaDoCaso?: RespostaDoCasoNoTurno;
  resolvedAgent?: TurnAgentResolution;
  /**
   * (C01, -c01.3, rodada 3) Até onde a preparação do turno chegou — preenchida pelo
   * turno, lida pela escolta da preparação (`comPassagemSeAPreparacaoFalhar`). Posta
   * por `runAgentTurn`; quem chama não a passa.
   */
  marcaDaPreparacao?: MarcaDaPreparacao;
  /** número (channel_sessions.id do CRM) — chave da serialização anti-ban do envio. */
  channelSessionId: string;
  /** conversa do CRM — destino do send_message. */
  conversationId: string;
  /** Id da mensagem que criou o job inbound; não é usado por follow-ups. */
  inboundMessageId?: string;
  /** monta a abertura APÓS o ritual de leitura (inbound vs. bloco temporal do follow-up). */
  buildOpening: (ritual: {
    previous: LeadCheckpointRow | null;
    leadState: LeadStateRow | null;
    context: LeadContext;
    /** índice da memória do lead (F3-05), já dentro do orçamento; vai no sufixo. */
    notesIndexBlock: string;
    /**
     * Compromissos já marcados deste contato (issue #512).
     *
     * OPCIONAL pela mesma razão que `projeta`, e ela é externa ao desenho:
     * `tests/invariants/**` é congelado por hook de governança, e torná-lo
     * obrigatório forçaria a editar um invariante existente só para satisfazer
     * o compilador.
     */
    compromissosBlock?: string;
    /** O anúncio que o contato clicou (vazio = não veio de anúncio). */
    origemBlock?: string;
    /** Texto exato da mensagem que acordou este turno inbound. */
    currentInboundText?: string;
    /**
     * Projetar o contexto (spec 16 §4)? Decidido pelo turno, ver `turnoProjeta`.
     *
     * OPCIONAL no tipo, e a razão é externa ao desenho: `tests/invariants/**` é
     * congelado por hook de governança, e torná-lo obrigatório forçaria a editar
     * um invariante existente só para satisfazer o compilador — o que a catraca
     * proíbe, com razão. `runAgentTurn` SEMPRE o passa; o opcional só existe para
     * quem constrói um ritual à mão (testes).
     *
     * O custo está registrado: um chamador novo que esqueça o campo não projeta,
     * em silêncio. A direção do esquecimento é a segura (comportamento de hoje,
     * com o gate de saída cobrindo), mas é esquecimento mesmo assim.
     */
    projeta?: boolean;
    /** ferramentas que saíram para o Operador — o prompt não pode citá-las. */
    entregues?: readonly string[];
  }) => string;
}

/**
 * Núcleo do run do agente, compartilhado por inbound_turn (F2-09) e followup_turn
 * (F3-03): ritual de abertura, loop de tools, fechamento com checkpoint e veto. Não
 * guarda NADA entre invocações — sessão fresca por job (todo estado no closure). O
 * que varia entre os dois tipos de turno vem em `input` (AgentTurnInput).
 */
/**
 * O aviso de que o agente atendeu SEM as capacidades configuradas.
 *
 * Vai para a Central de avisos (`agent_inbox_items`) porque é lá que o dono do
 * negócio olha — log de worker em VPS não é superfície de nada.
 *
 * Dedup por episódio ABERTO da organização (mesmo padrão do handoff): o defeito
 * é sistêmico, não por conversa, e uma retentativa em rajada viraria dezenas de
 * linhas idênticas — inbox inundado é inbox ignorado. Quem resolver o item e
 * vir o problema voltar recebe um item novo, que é o comportamento certo.
 *
 * Best-effort de propósito: se ATÉ o aviso falhar, o turno continua. Derrubar o
 * atendimento do cliente para reclamar de uma tool extra seria trocar um
 * problema pequeno por um grande.
 */
export async function avisarCapacidadesAusentes(
  db: pg.Pool,
  tenantId: string,
  conversationId: string,
  detalhe: string,
  log: Logger,
): Promise<void> {
  try {
    await db.query(
      `insert into agent_inbox_items (organization_id, kind, severity, title, body, ref_kind, ref_id)
       select $1, 'capabilities_missing', 'critical', $2, $3, 'conversation', $4
        where not exists (
          select 1 from agent_inbox_items
           where organization_id = $1 and kind = 'capabilities_missing' and status = 'open'
        )`,
      [
        tenantId,
        'O agente atendeu sem as capacidades que você ligou',
        'As ferramentas configuradas na tela do agente não puderam ser carregadas neste ' +
          'atendimento, e ele respondeu ao cliente sem elas. A conversa não foi interrompida. ' +
          `Motivo técnico: ${detalhe}`,
        conversationId,
      ],
    );
  } catch (err) {
    log.warn('aviso de capacidades ausentes não foi gravado', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
  }
}

/**
 * AS DETERMINÍSTICAS DO INBOUND, TAMBÉM ANTES DO RASCUNHO DO ASSISTIDO (#1648).
 *
 * O ramo assistido devolvia ANTES das detecções de STOP/opt-out e de pedido de
 * humano. Na prática o contato escrevia "pare de me mandar mensagem" e o bot
 * seguia elegível: sem silêncio durável (`force_human` +
 * `bot_silenced_until='infinity'`), sem cancelamento dos follow-ups agendados e
 * sem item de handoff na Central — só um rascunho na fila de aprovação, que
 * alguém podia nunca aprovar. Risco de LGPD: o pedido de parar ficava
 * dependendo de uma autorização humana que podia nunca vir, e quando ela vinha
 * o contato já tinha recebido mais mensagens no meio-tempo.
 *
 * Estas detecções são regex sobre o que o cliente ainda NÃO teve resposta — não
 * gastam token, não chamam modelo e não dependem do modo de operação. É por
 * isso que elas podem (e devem) rodar aqui, antes do desvio para
 * `generateReplyDraft`, com o MESMO mecanismo durável do caminho automático:
 *
 *   1. `avisarLeadDaEscalacao` PRIMEIRO — ordem obrigação, não estilo: o aviso
 *      tem de sair antes de `force_human` armar o gate que o vetaria;
 *   2. `performHumanHandoff` — silencia para sempre, cancela os crons
 *      pendentes, grava a passagem e abre (ou adenda) o item na Central.
 *
 * Idempotente, como lá: um retry re-executa tudo sem duplicar efeito. Devolve
 * `true` quando o turno foi silenciado — aí não há rascunho o que rascunhar e
 * nada mais pode sair nele.
 */
export async function deteccoesDeterministicasDoAssistido(
  pool: pg.Pool,
  deps: InboundTurnDeps,
  args: {
    job: JobRow;
    tenantId: string;
    conversationId: string;
    channelSessionId: string;
    leadId: string;
    agent: PublishedAgentConfig;
    log: Logger;
    /**
     * Mensagem fixada no job — plano B quando a leitura do contexto do lead
     * falha. Um pedido de parar não pode virar "sem detecção" só porque o CRM
     * está fora do ar; a mensagem que acordou o turno é a mesma de sempre.
     */
    inboundMessageId?: string;
  },
): Promise<boolean> {
  const { job, tenantId, conversationId, channelSessionId, leadId, agent, log } = args;
  const clock = deps.clock ?? ((): Date => new Date());

  // O QUE O CLIENTE DISSE e ainda não foi respondido — a MESMA fonte do caminho
  // automático (`inboundsNaoRespondidos`): um pedido de parar que chegou na 2ª
  // mensagem de uma rajada não pode ser calado por ler só a última linha.
  let inboundsPendentes: string[] = [];
  let optedOutThisTurn = false;
  let lgpd: AvisoDeEscalacaoOpts['lgpd'];
  let contextoLido = false;
  try {
    const abertura = await getLeadContext(
      pool,
      deps.crmCfg,
      {
        tenantId,
        leadId,
        conversationId,
        fuso: await fusoDaOrganizacao(pool, tenantId, log),
      },
      { historyLimit: agent.historyMessageWindow, maxTokens: agent.historyTokenWindow },
    );
    if (abertura.ok) {
      contextoLido = true;
      // (C01, -c01.5) Sem as respostas de formulário (`semRespostasDeFormulario`).
      inboundsPendentes = inboundsNaoRespondidos(semRespostasDeFormulario(abertura.context.messages));
      optedOutThisTurn = abertura.context.contact.is_blocked;
      lgpd = abertura.lgpd;
    } else {
      log.warn('modo assistido: contexto do lead não lido — detecção cai na mensagem fixada', {
        code: abertura.error.code,
      });
    }
  } catch (err) {
    log.warn('modo assistido: contexto do lead falhou — detecção cai na mensagem fixada', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
  }
  // O plano B NUNCA sobrescreve o contexto lido: ele existe só quando a leitura
  // falhou, e aí a mensagem fixada no job é o que temos.
  if (!contextoLido && args.inboundMessageId !== undefined) {
    try {
      const fixada = await mensagemFixadaDoJob(pool, {
        tenantId,
        conversationId,
        inboundMessageId: args.inboundMessageId,
      });
      if (fixada !== null && !fixada.formulario && fixada.corpo.trim() !== '') inboundsPendentes = [fixada.corpo];
    } catch (err) {
      log.warn('modo assistido: mensagem fixada não lida — sem detecção neste turno', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
      });
    }
  }

  /** Args do aviso, montados NO MOMENTO do uso — o canal nasce só se algo casar. */
  const avisoDaEscalacao = (): {
    ids: AvisoDeEscalacaoIds;
    base: Omit<AvisoDeEscalacaoOpts, 'motivo'>;
  } => ({
    ids: {
      tenantId,
      leadId,
      conversationId,
      channelSessionId,
      jobId: job.id,
      jobClaim: claimOfJob(job),
    },
    base: {
      channel: deps.channel
        ? deps.channel(pool)
        : new WahaChannelAdapter(pool, { ...deps.crmCfg, agentActorId: agent.agentId }),
      optedOutThisTurn,
      // #2112: o TIPO do turno decide a janela do aviso — inbound/case respondem,
      // follow-up dispara. Mesmo discriminador do resto do turno (`eTurnoDeResposta`).
      origem: tipoDeEnvio(eTurnoDeResposta(job)),
      now: clock(),
      log,
      ...(lgpd !== undefined ? { lgpd } : {}),
      agentId: agent.agentId,
      ...(deps.knobs.disclosureMode !== undefined
        ? { disclosureMode: deps.knobs.disclosureMode }
        : {}),
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
    },
  });

  // PLANO B SEM CONTEXTO = SEM `lgpd`: com ele nulo o gate de LGPD passa direto
  // (`before-send.ts`), e um contato anonimizado receberia o aviso. Nesse ramo o
  // aviso sai por `avisarLeadLendoOContato`, que lê o contato do banco.
  const semInsumosDoContexto = ({
    optedOutThisTurn: _bloqueado,
    lgpd: _lgpd,
    ...resto
  }: Omit<AvisoDeEscalacaoOpts, 'motivo'>): Omit<
    AvisoDeEscalacaoOpts,
    'motivo' | 'optedOutThisTurn' | 'lgpd'
  > => resto;

  const pediuPessoa = inboundsPendentes.some(
    (texto) =>
      detectHumanHandoffRequest(texto) ||
      matchesHandoffKeyword(texto, agent.handoffKeywords),
  );
  if (pediuPessoa && passagemDesligada(agent)) {
    // (C01, -c01.15, P1) Passagem desligada: o pedido abre o caso (e move o card) e o
    // rascunho segue — sem aviso, sem silêncio. O STOP ambíguo, logo abaixo, não muda.
    const caso = await abrirCasoDoPedidoDePessoa(
      pool,
      { tenantId, leadId, conversationId, agentId: agent.agentId },
      { pendentes: inboundsPendentes, log },
    );
    log.info('pedido de uma pessoa com a passagem desligada (modo assistido): caso aberto e o rascunho segue', {
      kind: job.kind,
      caso_ja_aberto: caso.jaHavia,
    });
  } else if (pediuPessoa) {
    const briefing = montarBriefingDaPassagem({
      checkpoint: await latestCheckpoint(pool, tenantId, leadId),
      pendentesDoCliente: inboundsPendentes,
      motivo: { codigo: 'requested_human' },
    });
    const aviso = avisoDaEscalacao();
    const desfecho = contextoLido
      ? await avisarLeadDaEscalacao(pool, aviso.ids, { ...aviso.base, motivo: 'pediu_humano' })
      : await avisarLeadLendoOContato(pool, aviso.ids, {
          ...semInsumosDoContexto(aviso.base),
          motivo: 'pediu_humano',
        });
    await performHumanHandoff(
      pool,
      { tenantId, leadId, conversationId },
      {
        reason: 'requested_human',
        conversationSummary: briefing.body,
        passagem: { origem: 'pedido_explicito', motivoCodigo: 'requested_human', briefing },
        avisoAoLead: desfecho,
        log,
      },
    );
    log.info(
      'handoff humano acionado por pedido explícito do lead (modo assistido, detecção determinística)',
      { kind: job.kind, lead_avisado: desfecho.avisado },
    );
    return true;
  }

  // STOP AMBÍGUO — o rascunho pendente NÃO segura este ramo: o pedido de parar
  // vale por si, e é ele que cancela os follow-ups agendados (LGPD #1648).
  if (inboundsPendentes.some((texto) => detectAmbiguousOptOut(texto))) {
    const briefing = montarBriefingDaPassagem({
      checkpoint: await latestCheckpoint(pool, tenantId, leadId),
      pendentesDoCliente: inboundsPendentes,
      motivo: { codigo: 'suspected_optout' },
    });
    const aviso = avisoDaEscalacao();
    const desfecho = contextoLido
      ? await avisarLeadDaEscalacao(pool, aviso.ids, { ...aviso.base, motivo: 'suspeita_de_opt_out' })
      : await avisarLeadLendoOContato(pool, aviso.ids, {
          ...semInsumosDoContexto(aviso.base),
          motivo: 'suspeita_de_opt_out',
        });
    await performHumanHandoff(
      pool,
      { tenantId, leadId, conversationId },
      {
        reason: 'suspected_optout',
        conversationSummary: briefing.body,
        inboxTitle: 'Suspeita de opt-out — confirmar bloqueio do contato no CRM',
        passagem: { origem: 'opt_out_provavel', motivoCodigo: 'suspected_optout', briefing },
        avisoAoLead: desfecho,
        log,
      },
    );
    log.info(
      'possível opt-out detectado no modo assistido — bot silenciado, follow-ups cancelados e escalado ao humano',
      { kind: job.kind, lead_avisado: desfecho.avisado },
    );
    return true;
  }

  // Opt-out JÁ registrado na fonte (CRM): sem mensagem nova que casasse acima,
  // mas os crons podem ter nascido depois do bloqueio. Idempotente — o mesmo
  // cancel que o handoff acima compartilha (F4-07).
  if (optedOutThisTurn) {
    const canceled = await cancelPendingCronsForLead(pool, tenantId, leadId);
    if (canceled > 0) {
      log.info('opt-out já registrado — follow-ups agendados cancelados (modo assistido)', {
        canceled,
      });
    }
  }
  return false;
}

/**
 * O NÚCLEO DO TURNO, SEMPRE SOB A ESCOLTA DO ORÇAMENTO.
 *
 * Esta função é o único ponto do produto por onde os três kinds de turno de
 * lead passam (`inbound_turn`, `followup_turn`, `case_reply_turn` — quatro call
 * sites), e por isso é aqui que a escolta mora. Envolver o turno INTEIRO, e não
 * as chamadas de modelo, é o que faz a proteção alcançar as chamadas indiretas
 * (`classifyStage`, `maybeCompact`/flush) — que são justamente as PRIMEIRAS do
 * turno, e portanto as que estouram primeiro quando o teto acabou. Ver o
 * cabeçalho de `comHandoffSeOrcamentoAcabar` para o defeito medido.
 *
 * `executarTurnoDoAgente` NÃO é exportada de propósito: exportá-la criaria um
 * caminho para o turno rodar desescoltado, e a guarda de artefato
 * (`tests/unit/handoff-por-orcamento.test.ts`) conta exatamente um call site.
 */
export async function runAgentTurn(
  deps: InboundTurnDeps,
  job: JobRow,
  pool: pg.Pool,
  ctx: { workerId: string },
  input: AgentTurnInput,
): Promise<void> {
  const leadIdDoJob = job.contact_id;
  if (leadIdDoJob === null) {
    throw new Error('job de turno sem contact_id — o CHECK da fila deveria impedir');
  }
  const logDaEscolta = withFields(deps.log, {
    job_id: job.id,
    tenant_id: job.organization_id,
    lead_id: leadIdDoJob,
  });
  // (C01, -c01.3, rodada 3) A marca da preparação viaja no `input` até o turno: é por
  // ela que a escolta da preparação, logo abaixo, sabe até onde o turno chegou.
  const marca = marcaDaPreparacaoNova();
  input = { ...input, marcaDaPreparacao: marca };
  const turno = comHandoffSeOrcamentoAcabar(
    {
      pool,
      tenantId: job.organization_id,
      leadId: leadIdDoJob,
      conversationId: input.conversationId,
      briefingDoCheckpoint: () =>
        briefingDoCheckpointDuravel(pool, job.organization_id, leadIdDoJob, logDaEscolta),
      // O canal nasce DENTRO da closure: instanciá-lo aqui faria todo turno feliz
      // pagar por um adapter que só o caminho de erro usa. Sem `agentActorId` de
      // propósito — quando o teto estoura antes da primeira chamada, não houve
      // agente resolvido para creditar.
      avisarLead: (corpo) =>
        avisarLeadLendoOContato(
          pool,
          {
            tenantId: job.organization_id,
            leadId: leadIdDoJob,
            conversationId: input.conversationId,
            channelSessionId: input.channelSessionId,
            jobId: job.id,
          },
          {
            motivo: 'orcamento_de_ia',
            channel: (deps.channel ?? ((p: pg.Pool) => new WahaChannelAdapter(p, deps.crmCfg)))(
              pool,
            ),
            // #2112: a escolta roda no turno INTEIRO, inclusive num follow-up —
            // o tipo do turno é o que diz qual janela o gate do aviso avalia.
            origem: tipoDeEnvio(eTurnoDeResposta(job)),
            now: deps.clock?.() ?? new Date(),
            log: logDaEscolta,
            ...(deps.knobs.disclosureMode !== undefined
              ? { disclosureMode: deps.knobs.disclosureMode }
              : {}),
            ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
            // (C01, -c01.15, P3) Com a passagem desligada, a frase de verificação no lugar
            // do aviso de que uma pessoa vai assumir.
            ...(corpo !== undefined ? { corpo } : {}),
          },
        ),
      // (C01, -c01.15, P3) A marca diz se o turno chegou a ler o agente; antes disso, a
      // versão publicada do agente da conversa (nunca lança: erro → passagem de hoje).
      passagemDesligada: async () => {
        if (marca.passagemDesligada !== undefined) return marca.passagemDesligada;
        try {
          return await passagemDesligadaNaConversa(
            createAdminClient(),
            job.organization_id,
            input.conversationId,
          );
        } catch {
          return false;
        }
      },
      log: logDaEscolta,
    },
    () => executarTurnoDoAgente(deps, job, pool, ctx, input),
  );
  // (C01, -c01.3, rodada 3) Por fora da escolta do orçamento, a da preparação: a falha
  // que esgota as tentativas antes do corpo do turno passa à equipe. O turno (com a
  // escolta do orçamento) já começou acima; esta só observa o desfecho dele. O teto de
  // orçamento não passa por ela (`falhaEsgotaAsTentativas`): é da escolta de dentro.
  await comPassagemSeAPreparacaoFalhar(
    {
      pool,
      job,
      conversationId: input.conversationId,
      channelSessionId: input.channelSessionId,
      marca,
      canal: (agentId) =>
        (
          deps.channel ??
          ((p: pg.Pool) =>
            new WahaChannelAdapter(
              p,
              agentId !== null ? { ...deps.crmCfg, agentActorId: agentId } : deps.crmCfg,
            ))
        )(pool),
      fraseDeEspera: deps.knobs.fraseDeEspera ?? FRASE_DE_ESPERA_PADRAO,
      now: () => deps.clock?.() ?? new Date(),
      log: logDaEscolta,
      ...(deps.knobs.disclosureMode !== undefined
        ? { disclosureMode: deps.knobs.disclosureMode }
        : {}),
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
    },
    () => turno,
  );
}

/**
 * Este turno termina em mensagem PARA O LEAD? Só esses são adiados pela janela
 * anti-ban — adiar os outros seria parar trabalho interno por causa de um
 * horário que não é dele.
 *
 *   * `inbound_turn` / `case_reply_turn` — respondem o cliente, sempre.
 *   * `followup_turn` — só com `purpose: 'send_message'`. Os outros dois
 *     propósitos do fluxo (`classify`, `plan_timing`) são leitura e
 *     planejamento: não abrem o WhatsApp de ninguém.
 *   * `operator_turn` — retaguarda (mexe no funil), nunca fala com o lead.
 */
/**
 * ═══ RESPOSTA vs RETOMADA — a distinção que a janela da 0495 faz ═══
 *
 * `turnoVaiFalarComOLead` admite `followup_turn`, que RETOMA conversa parada — e
 * retomar NÃO é responder: abrir `followup_turn` junto faria o número mandar
 * "e aí, tudo certo?" às 4h para quem dormiu.
 *
 * Só a REAÇÃO a uma mensagem recebida lê a janela de resposta. `case_reply_turn`
 * entra porque responde a um caso em aberto: ninguém "chama" um caso, o caso chama.
 */
export function eTurnoDeResposta(job: Pick<JobRow, 'kind'>): boolean {
  return job.kind === 'inbound_turn' || job.kind === 'case_reply_turn';
}

function turnoVaiFalarComOLead(job: JobRow): boolean {
  if (job.kind === 'inbound_turn' || job.kind === 'case_reply_turn') return true;
  if (job.kind !== 'followup_turn') return false;
  const purpose = (job.payload as { purpose?: unknown } | null)?.purpose;
  return purpose === undefined || purpose === 'send_message';
}

async function executarTurnoDoAgente(
  deps: InboundTurnDeps,
  job: JobRow | null,
  pool: pg.Pool,
  ctx: { workerId: string },
  input: AgentTurnInput,
  preview?: TurnPreview,
): Promise<void> {
  // (C01, -c01.3, rodada 3) Até onde a preparação chegou, para a escolta de
  // `runAgentTurn`; a prévia não tem escolta e leva uma marca só sua.
  const marca = input.marcaDaPreparacao ?? marcaDaPreparacaoNova();
  const liveJob = (): JobRow => {
    if (!job) throw new Error('preview_operational_job_forbidden');
    return job;
  };
  const tenantId = preview?.organizationId ?? liveJob().organization_id;
  // Empty exists only in the in-memory scenario. Every CRM read uses preview's
  // context and all operational tools are replaced before entering the loop.
  const leadId = preview?.contactId ?? (preview ? '' : liveJob().contact_id);
  if (leadId === null) throw new Error('turn_without_contact');
  // O RELÓGIO, declarado antes de qualquer guarda de janela.
  //
  // Ele já existia — 330 linhas ABAIXO, depois das duas guardas que mais
  // dependem dele. O contrato de `InboundTurnDeps.clock` diz "a janela horária
  // do gate anti-ban é avaliada nele", e as duas guardas chamavam `new Date()`
  // cru: o relógio injetado não alcançava justamente o que ele existe para
  // fixar. Em produção dá no mesmo; no CI, a hora real do runner decidia, e a
  // suíte de invariantes ficava vermelha das 22h às 7h (fuso do tenant) — nove
  // horas por dia em que um PR reprova por causa do relógio de parede.
  const clock = deps.clock ?? ((): Date => new Date());
  const inicioDoProcessamento = performance.now();
  const contextKnobs = {
    historyLimit: deps.knobs.historyLimit,
    maxTokens: deps.knobs.maxContextTokens,
  };
  // Contexto do RUN em toda linha de log do turno (F2-16): job_id É o run id.
  const runLog = withFields(deps.log, {
    job_id: job?.id ?? null,
    preview_run_id: preview?.runId,
    tenant_id: tenantId,
    lead_id: leadId,
  });

  // AS DUAS CAMADAS QUE CUSTAM DINHEIRO, resolvidas UMA vez por turno.
  //
  // Os knobs (`deps.knobs.jailbreak`, `deps.knobs.promiseSemantic`) nascem no boot
  // do worker e valem para a instalação inteira; a linha em `org_guardrail_layers`
  // é a preferência de QUEM PAGA a consulta. Sem linha, `camadaLigada` devolve o
  // padrão do ambiente — aplicar a migration não muda o comportamento de quem já
  // decidiu no `.env`.
  //
  // Lido aqui, e não em cada ponto de uso: os dois consumidores ficam a ~900
  // linhas de distância um do outro, e duas queries para a mesma pergunta viram,
  // com o tempo, duas respostas.
  const camadas = await lerCamadasDaOrg(pool, tenantId);
  // O fuso da ORGANIZAÇÃO — o que o bloco `## Agora` usa lá embaixo, na montagem
  // da abertura. Lido aqui pela mesma razão da linha acima: uma query por turno,
  // longe do ponto de uso, para não virar duas respostas para a mesma pergunta.
  // Nunca lança e nunca vem vazio (ver `fuso-da-org.ts`).
  const fusoDaOrg = await fusoDaOrganizacao(pool, tenantId, runLog);

  // F4-06 (acceptance 2): lead em handoff humano → NO-OP no INÍCIO do turno, antes de
  // qualquer chamada de modelo/CRM. O bot silenciou (bot_silenced_until='infinity', cache
  // do force_human do CRM) e só o humano/CRM libera — o agente nunca reassume (regra dura 2).
  if (!preview && (await isLeadInHandoff(pool, tenantId, leadId))) {
    runLog.info('turno pulado — lead em handoff humano (bot silenciado)', { kind: liveJob().kind });
    return;
  }

  // GATE DE ELEGIBILIDADE (opt-in por canal — `metadata.ai_gate = 'allowlist'`).
  // Segunda checagem, defesa em profundidade: o drain já barra antes de
  // enfileirar, mas um job pode ter sido enfileirado quando a conversa ainda
  // estava autorizada e um humano assumiu no meio-tempo, ou o gate do canal
  // mudou. Canal 'open' (default) → `permite:true`, nada muda. NO-OP no início do
  // turno, antes de qualquer chamada de modelo — mesmo lugar e mesmo custo do
  // veto de handoff acima.
  if (!preview) {
    try {
      const elegib = await decidirElegibilidadeDaConversa(pool, {
        organizationId: tenantId,
        conversationId: input.conversationId,
        agora: clock(),
        ttlMs: deps.knobs.allowlistTtlMs ?? ALLOWLIST_TTL_MS_PADRAO,
      });
      if (elegib !== null && !elegib.permite) {
        runLog.info('turno pulado — conversa não elegível para IA', {
          kind: liveJob().kind,
          motivo: elegib.motivo,
        });
        return;
      }
      // KEEP-ALIVE: enquanto a conversa autorizada está viva, renova o carimbo —
      // assim uma negociação de semanas não expira pela janela de validade, mas um
      // contato que veio de uma submissão e sumiu volta a NÃO ser elegível depois
      // da janela. Só no modo 'allowlist' (motivo 'autorizado'); fire-and-forget.
      if (elegib !== null && elegib.motivo === 'autorizado' && liveJob().kind === 'inbound_turn') {
        pool
          .query(
            `update contacts set ai_authorized_at = now()
           where organization_id = $1 and id = $2 and ai_authorized_at is not null`,
            [tenantId, leadId],
          )
          .catch((err: unknown) => {
            runLog.warn('keep-alive da autorização de IA falhou', {
              error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
            });
          });
      }
    } catch (err) {
      runLog.warn('checagem de elegibilidade falhou no turno — seguindo', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
      });
    }
  }

  // JANELA ANTI-BAN (7h–22h por padrão, fuso do tenant): fora dela o turno é
  // ADIADO, não gasto.
  //
  // ⚠️ ISTO CONSERTA UMA MENSAGEM PERDIDA, não um custo. O gate de envio
  // (`pacingGate` em guardrails/before-send.ts) já vetava o envio fora da
  // janela — mas, no caminho do agente, esse veto vira ERRO DE ENSINO devolvido
  // ao modelo dentro do tool `send_message`. O turno terminava `ok`, sem
  // exceção, sem reagendamento e sem mensagem: o lead escrevia 22h e não recebia
  // NADA, nem naquele momento nem às 7h. Medido em produção (2026-08-18): run
  // `agent_turn` com status `ok` às 22:56 e zero outbound na conversa.
  //
  // O caminho determinístico de re-entrada já fazia o certo — "veto por JANELA
  // anti-ban não dropa — re-agenda para a próxima abertura" (followup-turn.ts) —
  // e é essa regra que passa a valer também para a resposta do agente.
  //
  // Só a JANELA adia. Cap diário e warm-up continuam com o gate de envio: eles
  // dependem de quanto já saiu hoje, e antecipá-los aqui adiaria turno que, na
  // hora do envio, teria passado.
  if (!preview && turnoVaiFalarComOLead(liveJob())) {
    const { knobs } = await loadChannelKnobs(pool, tenantId, input.channelSessionId, runLog);
    const agora = clock();
    const resposta = eTurnoDeResposta(liveJob());
    // `resposta` separa as janelas: reação a quem escreveu lê `resposta*` (0495,
    // que herda `window*` quando vazia); retomada e disparo leem `window*`.
    if (!janelaDeEnvioAberta(agora, knobs, resposta)) {
      const abertura = proximaAberturaDaJanela(agora, knobs, resposta);
      await rescheduleJob(pool, liveJob().id, ctx.workerId, {
        acquiredAt: claimOfJob(liveJob())?.acquired_at,
        delayMs: Math.max(abertura.getTime() - agora.getTime(), 1_000),
        reason: 'fora da janela anti-ban de envio — turno adiado para a abertura',
      });
      runLog.info('turno adiado — fora da janela anti-ban de envio', {
        janela: `${resposta ? knobs.respostaStartHour : knobs.windowStartHour}h-${resposta ? knobs.respostaEndHour : knobs.windowEndHour}h`,
        tipo: resposta ? 'resposta' : 'retomada',
        timezone: knobs.timezone,
        abertura: abertura.toISOString(),
      });
      // O adiamento deixa RASTRO VISÍVEL. Sem isto, o único registro de que o
      // número está calado morre no log do contêiner — e foi assim que uma
      // instalação passou um domingo inteiro muda, com todos os contêineres
      // `healthy` e o dono sem nada para olhar. Um aviso por canal, deduplicado
      // enquanto durar o silêncio; ver o cabeçalho de `aviso-de-janela.ts`.
      //
      // Fire-and-forget: telemetria nunca derruba um turno que já decidiu o que
      // fazer com a mensagem do cliente — e o job JÁ foi reagendado acima.
      try {
        const criados = await avisarJanelaFechada(pool, {
          tenantId,
          channelSessionId: input.channelSessionId,
          abertura,
          janela: `${resposta ? knobs.respostaStartHour : knobs.windowStartHour}h-${resposta ? knobs.respostaEndHour : knobs.windowEndHour}h`,
          timezone: knobs.timezone,
          domingoDesligado: !knobs.allowSunday,
        });
        if (criados > 0) {
          runLog.info('aviso de janela fechada aberto na Central', {
            channel_session_id: input.channelSessionId,
          });
        }
      } catch (err) {
        runLog.warn('não consegui abrir o aviso de janela fechada', {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        });
      }
      throw new JobSettledError(
        'fora da janela anti-ban — job reagendado para a abertura da janela',
      );
    }
    // A janela está ABERTA: se havia aviso de silêncio pendurado, ele morre
    // AQUI — no mesmo ponto que o abriu. Um aviso que só o humano fecha vira
    // dívida: na segunda o número volta a atender e o painel seguiria dizendo
    // que está calado.
    try {
      await resolverAvisoDeJanela(pool, {
        tenantId,
        channelSessionId: input.channelSessionId,
      });
    } catch (err) {
      runLog.warn('não consegui resolver o aviso de janela fechada', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
      });
    }
  }

  const routed = preview
    ? { config: preview.agent, routerId: null, intentName: null, confidence: null, outcome: 'preview' }
    : input.resolvedAgent ?? await resolveConversationTurn(pool, deps.llmCfg, {
        tenantId, leadId, jobId: liveJob().id,
        channelSessionId: input.channelSessionId,
        conversationId: input.conversationId,
        inbound: liveJob().kind === 'inbound_turn',
      }, { log: runLog, jev: deps.jev });
  const agentConfig = routed.config;
  // #2155 — o destino do card. `in` porque o ramo de preview/campanha devolve um
  // objeto literal SEM estes campos: sem a guarda, o tipo da união recusa a leitura.
  const destinoPipelineId = 'destinationPipelineId' in routed ? (routed.destinationPipelineId ?? null) : null;
  const destinoStageId = 'destinationStageId' in routed ? (routed.destinationStageId ?? null) : null;
  if (
    !preview &&
    agentConfig?.operationMode === 'assisted' &&
    job !== null &&
    (job.kind === 'inbound_turn' || job.kind === 'followup_turn')
  ) {
    // #1648 — as detecções DETERMINÍSTICAS (STOP/opt-out e pedido de humano)
    // rodam ANTES do desvio para o rascunho. Elas não gastam token e não
    // dependem do modo de operação, e o pedido de parar não pode esperar
    // aprovação humana para ser registrado (LGPD). `true` = turno silenciado
    // (aviso já enviado, silêncio durável e crons cancelados): aí não há
    // rascunho o que rascunhar.
    if (
      await deteccoesDeterministicasDoAssistido(pool, deps, {
        job,
        tenantId,
        conversationId: input.conversationId,
        channelSessionId: input.channelSessionId,
        leadId,
        agent: agentConfig,
        log: runLog,
        ...(input.inboundMessageId !== undefined
          ? { inboundMessageId: input.inboundMessageId }
          : {}),
      })
    ) {
      return;
    }
    const { generateReplyDraft } = await import('./reply-drafts');
    await generateReplyDraft(pool, deps, {
      organizationId: tenantId,
      conversationId: input.conversationId,
      contactId: leadId,
      channelId: input.channelSessionId,
      boundary: currentExecutionBoundary() ?? undefined,
      agent: agentConfig,
    });
    if (job.kind === 'followup_turn') {
      // #1648 (3): o follow-up do assistido caía no `return` genérico de baixo
      // e sumia — sem envio, sem rascunho e sem aviso. Vira rascunho, como o
      // inbound: o humano vê, edita, aprova ou rejeita.
      runLog.info('follow-up de agente assistido virou rascunho — nada sai sem aprovação', {
        conversation_id: input.conversationId,
      });
    }
    return;
  }
  if (!preview && agentConfig && (agentConfig.pausedAt || agentConfig.operationMode === 'assisted'))
    return;
  // (C01, -c01.3, rodada 3) Daqui em diante o agente fala: a falha da preparação na
  // última tentativa passa à equipe (`comPassagemSeAPreparacaoFalhar`).
  // (C01, -c01.6) Menos na reconsulta do gancho antes do turno: ela não tem mensagem
  // nova do cliente, e a frase de espera chegaria a quem não escreveu nada.
  marca.agenteFala = preview !== undefined || !eReconsultaDoGancho(liveJob().payload);
  marca.agentId = agentConfig?.agentId ?? null;
  marca.passagemDesligada = passagemDesligada(agentConfig);
  const agentOperation =
    !preview && agentConfig?.operationRevision
      ? {
          organizationId: tenantId,
          agentId: agentConfig.agentId,
          versionId: agentConfig.versionId,
          revision: agentConfig.operationRevision,
        }
      : undefined;
  if (agentOperation) setExecutionAgentOperation(agentOperation);
  marca.agentOperation = agentOperation ?? null;
  if (agentConfig !== null) {
    runLog.info('config do agente publicada em uso', {
      agent_id: agentConfig.agentId,
      agent_version_id: agentConfig.versionId,
      model: agentConfig.model,
      router_outcome: routed.outcome,
      intent: routed.intentName,
    });
  }
  // Horário de funcionamento da versão publicada (spec da tela: TriggerEditor).
  // Vale SÓ para o turno inbound: a janela do lojista é sobre QUANDO ele atende
  // quem chega, e adiar por ela um follow-up já prometido ao lead atrasaria uma
  // promessa que não é dele. O que segura o follow-up é a janela anti-ban logo
  // acima (`pacing/engine.ts`), que vale para os dois.
  //
  // Adia, não descarta: o job volta a 'pending' na abertura, SEM consumir
  // attempts (`rescheduleJob`) — quem escreveu 22h é atendido às 8h. O throw é
  // o contrato de `JobSettledError`: o run já dispôs do job, main.ts no-opa.
  if (!preview && liveJob().kind === 'inbound_turn' && agentConfig?.janelaDeAtendimento != null) {
    const esperaMs = msAteAJanelaAbrir(agentConfig.janelaDeAtendimento, clock());
    if (esperaMs !== null) {
      // O AVISO DE FORA DO HORÁRIO (#1926) — ANTES do adiamento, para sair na
      // hora em que a mensagem chegou. É resposta a quem escreveu primeiro (o
      // pacing lê a janela `resposta*` e o aviso CONTA no ledger); as réguas de
      // opt-out, teto de envio e LGPD continuam valendo — a ordem e os vetores
      // moram em `aviso-fora-do-horario.ts`. Qualquer erro aqui só PERDE um
      // aviso: o turno é adiado de qualquer forma, e a resposta não pode morrer
      // por causa de um recado.
      try {
        const aviso = await enviaAvisoForaDoHorario(
          portasDeProducao(pool, deps.crmCfg.supabase, runLog),
          {
            organizationId: tenantId,
            conversationId: input.conversationId,
            contactId: leadId,
            channelSessionId: input.channelSessionId,
            texto: agentConfig.avisoForaDoHorario ?? null,
            janela: agentConfig.janelaDeAtendimento,
            agora: clock(),
          },
        );
        runLog.info(
          aviso.enviar
            ? 'aviso de fora do horário enviado'
            : 'aviso de fora do horário não enviado',
          { motivo: aviso.enviar ? 'enviado' : aviso.motivo },
        );
      } catch (err) {
        runLog.warn('aviso de fora do horário falhou — o turno segue adiado para a abertura', {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
      }
      await rescheduleJob(pool, liveJob().id, ctx.workerId, {
        acquiredAt: claimOfJob(liveJob())?.acquired_at,
        delayMs: esperaMs,
        reason:
          'fora do horário de funcionamento do agente — turno adiado para a abertura da janela',
      });
      runLog.info(
        'turno adiado — fora do horário de funcionamento configurado na versão publicada',
        {
          agent_id: agentConfig.agentId,
          espera_ms: esperaMs,
          janela: `${agentConfig.janelaDeAtendimento.start}-${agentConfig.janelaDeAtendimento.end}`,
        },
      );
      throw new JobSettledError(
        'fora do horário de funcionamento — job reagendado para a abertura da janela',
      );
    }
  }

  // Fase 3: grava a decisão de roteamento e a aderência da conversa ao agente.
  // Fire-and-forget — falha de telemetria nunca derruba a resposta ao lead.
  if (!preview && routed.routerId !== null) {
    try {
      if (agentConfig !== null) {
        await pool.query(
          `update conversations
           set active_ai_agent_id = $3, active_intent = $4, active_agent_set_at = now()
           where organization_id = $1 and id = $2`,
          [tenantId, input.conversationId, agentConfig.agentId, routed.intentName],
        );
      }
      // A intenção e a confiança que ROTEARAM — do classificador, ou do Jev
      // quando a tarefa do roteador dele decide (`resolve-turn-agent.ts`). Quem
      // decidiu mora em `llm_calls` do mesmo `job_id` (purpose `intent_router`,
      // `origem_da_escolha = 'jev'`); o único leitor desta tabela
      // (`app/api/v1/ai/evolution`) conta roteamento, não quem o fez.
      await pool.query(
        `insert into ai_router_decisions
           (organization_id, router_id, conversation_id, intent_name, confidence, agent_id, outcome, job_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          tenantId,
          routed.routerId,
          input.conversationId,
          routed.intentName,
          routed.confidence,
          agentConfig?.agentId ?? null,
          routed.outcome,
          liveJob().id,
        ],
      );
    } catch (err) {
      runLog.warn('decisão do router não gravada', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
      });
    }
  }
  // #2155 — A INTENÇÃO TAMBÉM DIZ PARA ONDE O CARD VAI. O roteador escolhia o
  // agente e o card ficava no funil de entrada: o agente do produto não escrevia
  // nele, a conversa morria no time errado. Aplicado DEPOIS da decisão de
  // roteamento (mesmo agente, mesma intenção) e ANTES do turno do agente, para
  // que ele já responda com o card no funil certo. Silencioso por design: card
  // já no destino, destino já ocupado e alvo ambíguo não são erro (ver
  // `destino-da-intencao.ts`).
  if (!preview && destinoPipelineId !== null) {
    try {
      const destino = await aplicaDestinoDaIntencao({
        admin: deps.crmCfg.supabase,
        organizationId: tenantId,
        contactId: leadId,
        destinoPipelineId,
        destinoStageId,
        // Os funis de produto do roteador: quem tem card num deles e fala de outro
        // ganha um card a mais, não troca de funil (consórcio ↔ investimentos).
        funisDeProduto:
          routed.routerId === null
            ? []
            : await funisDeProdutoDoRoteador(deps.crmCfg.supabase, tenantId, routed.routerId),
        handlerCtx: {
          organization_id: tenantId,
          actor: {
            type: 'ai_agent',
            id: 'agent-engine',
            role: 'ai_operator',
            ...(agentConfig === null ? {} : { agent_id: agentConfig.agentId }),
          },
          requestId: liveJob().id,
        },
      });
      runLog.info('destino da intenção aplicado', {
        status: destino.status,
        pipeline_id: destinoPipelineId,
        intent: routed.intentName,
        ...(destino.error === undefined ? {} : { error: destino.error }),
        ...(destino.origemId === undefined ? {} : { origem: destino.origemId }),
        ...(destino.cloneId === undefined ? {} : { clone: destino.cloneId }),
      });
    } catch (err) {
      // Nunca derruba a resposta ao lead por causa do destino do card.
      //
      // A recusa da RÉGUA (#2297, caminho 1) não chega mais aqui: ela é
      // capturada dentro de `aplicaDestinoDaIntencao`, que conhece o negócio de
      // origem e abre o aviso na Central antes de devolver `recusado` — este
      // `catch` é a rede para o que não é recusa prevista (falha de banco na
      // leitura, por exemplo), e segue sem aviso porque não há negócio a apontar.
      runLog.warn('destino da intenção não aplicado', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
        pipeline_id: destinoPipelineId,
      });
    }
  }
  // Knobs por-turno: a versão publicada vence o env; sem ela, env (main.ts).
  const maxSteps = agentConfig?.maxSteps ?? deps.knobs.maxSteps;
  // Fallback de modelo das chamadas AUXILIARES (classificadores/compaction/promessa):
  // knob de env → modelo do agente PUBLICADO na tela → organizations.settings.llm.
  // Sem isso, self-host que configurou tudo pela tela (que não preenche default_model)
  // morria no primeiro classificador: "modelo LLM não definido".
  // A regra de ONDE o classificador auxiliar tira modelo + provider + credencial
  // mora em `aux-model-args.ts`, fora daqui, para poder ser exercitada por unit:
  // esta função precisa de banco, job e registry para rodar. Ver o defeito que a
  // originou (PR #151) no cabeçalho de lá.
  const argsAux = (configuredModel: string | undefined): AuxModelArgs =>
    auxModelArgs(configuredModel, agentConfig);

  /**
   * Os DOIS limites do histórico vêm da versão publicada — e o segundo vinha da
   * env, que é o defeito.
   *
   * A tela oferece "Tamanho máximo desse histórico" por agente e grava
   * `history_token_window` (default 8.000). O turno lia `historyMessageWindow`
   * dali e `maxTokens` de `LEAD_CONTEXT_MAX_TOKENS`, uma env com default 1.000
   * que sequer aparece no `.env.example`: quem configurava 8.000 na tela recebia
   * 1.000, sem nada dizer que o número não valia. Metade da versão publicada era
   * lida, metade não.
   *
   * O corte não morde na conversa curta de WhatsApp — ali quem limita é a janela
   * de mensagens (20 por padrão). Ele morde exatamente onde dói: mensagem longa
   * e áudio transcrito, quando o histórico é a única coisa que sustenta o fio da
   * conversa. O ramo sem versão publicada segue com os knobs da instalação, que
   * é o único caso em que ela é a fonte legítima.
   */
  const turnContextKnobs =
    agentConfig !== null
      ? {
          historyLimit: agentConfig.historyMessageWindow,
          maxTokens: agentConfig.historyTokenWindow,
        }
      : contextKnobs;

  // Ritual de abertura: playbook por ponteiro + checkpoint + contexto curado.
  // Com agente publicado, o system_prompt DELE é a camada tenant (platform de
  // compliance continua à frente, sempre).
  //
  // As leituras da abertura correm em QUATRO trilhas paralelas: nenhuma escreve,
  // nenhuma está sob lock ou transação, e a única dependência entre elas — o
  // playbook precisa do contexto de prospecção — fica dentro da mesma trilha.
  // Em série eram 8 RTTs ao Supabase remoto antes de o modelo começar; assim são
  // 2 (a trilha mais funda). As 4 consultas em voo por turno são o formato das
  // trilhas, não um encaixe no pool: com QUEUE_MAX_CONCURRENCY=8 turnos abrindo
  // juntos, o pico chega a 32 leituras sobre 10 conexões (default do pg, knob
  // DB_POOL_MAX). O pg enfileira e nenhuma destas leituras segura conexão, então
  // o pior caso é espera de fila no pico, não erro nem deadlock.
  const [playbook, [skills, textoDaEntradaLido], orgMemory, [previous, leadState]] =
    await Promise.all([
      (async () => {
        const prospectingContext =
          !preview && input.conversationId
            ? await prospectingConversationContext(pool, tenantId, input.conversationId)
            : '';
        return loadPlaybook(
          pool,
          tenantId,
          agentConfig !== null ? { agentLayer: agentConfig.systemPrompt + prospectingContext } : undefined,
        );
      })(),
      // Skills situacionais (F3-09): índice (name+description) SEMPRE residente — vai junto do
      // system do playbook, no prefixo estável org-wide (disclosure progressivo; cacheável F2-17).
      // O CORPO só carrega no match, no sufixo por-lead (mais abaixo). loadSkills resolve os
      // ponteiros a cada run: trocar/rollback de skill = mover o ponteiro, sem restart.
      (async () =>
        [
          await loadSkills(pool, tenantId),
          input.inboundMessageId === undefined
            ? null
            : await loadInboundBodyForJob(pool, {
                tenantId,
                conversationId: input.conversationId,
                inboundMessageId: input.inboundMessageId,
              }),
        ] as const)(),
      // Fase 1 (harness): memória geral da org — prefixo estável, resolvida a cada
      // turno como o playbook (publicar ⇒ próximo turno vale). composeSystemPrompt já
      // encaixa playbook + memória + índice de skills no prefixo cacheável.
      loadOrgMemory(pool, tenantId),
      (async () =>
        [
          preview ? (preview.previous ?? null) : await latestCheckpoint(pool, tenantId, leadId),
          preview?.kind === 'sandbox' ? null : await getLeadState(pool, tenantId, leadId),
        ] as const)(),
    ]);
  // (C01, -c01.5) `let`: o gancho antes do turno troca o texto neutro de uma resposta
  // de formulário pelo resumo dela, depois das checagens que leem o texto neutro.
  let currentInboundText = textoDaEntradaLido;
  const skillIndex = renderSkillIndex(skills);
  const systemWithMemory = composeSystemPrompt({
    playbookPrompt: playbook.prompt,
    orgMemoryBlock: renderOrgMemory(orgMemory),
    skillIndex,
  });
  // Spec 15 §5.2: bloco das tools de caso SEMPRE residente (não invalida o prefixo
  // cacheável — mesmo espírito do índice de skills) quando a tela habilita. O bloco da
  // Agenda segue o mesmo padrão, condicionado a `crm_book_appointment` estar entre as
  // tools publicadas — ver comentário de `agendaSystemBlock`. `TRANSPARENCIA_SYSTEM_BLOCK`
  // não depende de nenhuma feature — todo agente publicado o recebe.
  // (C01, -c01.15) Com a passagem desligada (`passagemDesligada`), os dois blocos mandam
  // "vou verificar e já te retorno" e proíbem "ficou registrado"; ligada, os de sempre.
  const semPassagem = passagemDesligada(agentConfig);
  // (C01, -c01.15) A frase dos fail-safes: sem passagem, a de verificação (a conversa não
  // passa a ninguém, e a de espera diz que "uma pessoa continua a conversa").
  const fraseDoFailSafe = semPassagem ? FRASE_DE_VERIFICACAO : (deps.knobs.fraseDeEspera ?? FRASE_DE_ESPERA_PADRAO);
  const blocosResidentes = [
    systemWithMemory,
    semPassagem ? TRANSPARENCIA_SYSTEM_BLOCK_SEM_PASSAGEM : TRANSPARENCIA_SYSTEM_BLOCK,
  ];
  if (agentConfig !== null && agentConfig.casesEnabled)
    blocosResidentes.push(semPassagem ? CASES_SYSTEM_BLOCK_SEM_PASSAGEM : CASES_SYSTEM_BLOCK);
  // Spec 15 §5.2 / doutrina da Agenda: a régua é o que o agente TEM — ver
  // `blocosDeAgendaResidentes`, que decidiu isto num lugar só para poder ser
  // testada (o bloco da cadeia nomeia `crm_list_event_types`, e nomear
  // ferramenta ausente faz o modelo tentar chamá-la).
  if (agentConfig !== null) blocosResidentes.push(...blocosDeAgendaResidentes(agentConfig.toolIds));
  if (preview)
    blocosResidentes.push(
      'MODO PRÉVIA: proponha a resposta com send_message. Operações são propostas separadas; nunca diga que executou uma proposta. Nenhum envio real acontece.',
    );
  const system = blocosResidentes.join('\n\n');
  const openingContext = preview
    ? preview.context
    : await getLeadContext(
        pool,
        deps.crmCfg,
        {
          tenantId,
          leadId,
          conversationId: input.conversationId,
          fuso: fusoDaOrg,
          // (C01, -c01.5) Os campos do card só com o gancho antes do turno ligado.
          camposDoCard: deps.knobs.ganchoAntesDoTurno !== undefined,
        },
        turnContextKnobs,
      );
  if (!openingContext.ok) {
    // Sem contexto não há turno: transiente (CRM fora) OU permanente (lead
    // sumiu) — ambos re-tentam pela fila e morrem em 'dead' se persistirem.
    throw new Error(`abertura do turno falhou em get_lead_context (${openingContext.error.code})`);
  }

  // Seam de canal (F2-25): o envio vai SÓ pela interface ChannelAdapter — o
  // default WAHA-via-CRM envolve o sink F2-06. Instanciado por job (o pool é
  // per-job neste codebase); trocar o adapter não muda nada abaixo.
  // Fase 2B: o envio carrega o ai_agents.id REAL como ator (audit/metadata do
  // CRM apontam o agente publicado, não um id genérico).
  //
  // ⚠️ Ele nasce AQUI, e não depois da compactação como antes, porque os dois
  // desvios determinísticos logo abaixo — pedido de humano e suspeita de
  // opt-out — passaram a FALAR com o lead antes de silenciar. Eles rodam antes
  // de qualquer chamada de modelo; o canal precisa existir antes deles.
  const turnCrmCfg =
    agentConfig !== null ? { ...deps.crmCfg, agentActorId: agentConfig.agentId } : deps.crmCfg;
  const channel = preview
    ? null
    : (deps.channel ?? ((p: pg.Pool) => new WahaChannelAdapter(p, turnCrmCfg)))(pool);
  const liveChannel = (): ChannelAdapter => {
    if (!channel) throw new Error('preview_transport_forbidden');
    return channel;
  };
  // Apaga a renovação do "digitando…" (ver `manterDigitando`). Começa como no-op:
  // turno de preview ou de retaguarda nunca acende, e parar o que não acendeu é nada.
  let pararDigitando: () => void = () => {};
  // STOP lido no turno (fonte: CRM via get_lead_context) — combinado com o cache
  // durável leads.is_opted_out no gate 1 da cadeia (F2-13).
  const optedOutThisTurn = openingContext.context.contact.is_blocked;
  // LGPD (F4-09): base legal/anonimização do CRM lidas na abertura do turno (fonte confiável,
  // regra dura nº 1) — o gate LGPD da cadeia veta anonimizado (sempre) e 1º toque de prospecção
  // sem base legal. Resposta a inbound (isProspecting=false) não dispara o veto de base legal.
  const lgpd = openingContext.lgpd;

  /** Argumentos fixos do aviso ao lead — os dois desvios abaixo só trocam o motivo. */
  const avisoDaEscalacao = () => ({
    ids: {
      tenantId,
      leadId,
      conversationId: input.conversationId,
      channelSessionId: input.channelSessionId,
      jobId: liveJob().id,
      jobClaim: claimOfJob(liveJob()),
      agentOperation,
    },
    base: {
      channel: liveChannel(),
      optedOutThisTurn,
      // #2112: o TIPO do turno decide a janela do aviso — `inbound_turn`/
      // `case_reply_turn` respondem a quem escreveu; `followup_turn` é disparo
      // (retomada), e o aviso de escalação dentro dele tem de cair na janela de
      // `window_*`. Mesmo discriminador do resto do turno.
      origem: tipoDeEnvio(eTurnoDeResposta(liveJob())),
      now: clock(),
      log: runLog,
      lgpd,
      agentId: agentConfig?.agentId ?? null,
      ...(deps.knobs.disclosureMode !== undefined
        ? { disclosureMode: deps.knobs.disclosureMode }
        : {}),
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
    },
  });

  // F4-06 (acceptance 1): detecção DETERMINÍSTICA (regex PT-BR, sem LLM) de pedido explícito
  // de atendimento humano na última mensagem do lead. Handoff é cidadão de 1ª classe (exigência
  // Meta fiscalizada, blueprint 5.5) — dispara ANTES do modelo: o bot não gasta LLM.
  // A ação (CRM force_human + cache + cancela crons + inbox) é idempotente.
  //
  // ⚠️ ORDEM: AVISA e SÓ ENTÃO silencia. Não é preferência de redação — é a única
  // ordem que funciona. `performHumanHandoff` grava `contacts.force_human = true`,
  // e o gate 1 da cadeia (`stopGate`) lê `(is_blocked or force_human)` DIRETO da
  // fonte, sob o lock, a cada tentativa de envio. Avisar depois seria avisar
  // ninguém: a própria trava que a passagem acabou de armar veta a mensagem.
  // DUAS perguntas diferentes, duas fontes diferentes — e emendá-las foi o dano
  // colateral medido do pin.
  //
  //  • `mensagemDoJob` é O QUE ESTE TURNO RESPONDE. Vem pinada no
  //    `inbound_message_id`, para um registro concorrente não sequestrar o turno.
  //  • `inboundsPendentes` é O QUE O CLIENTE DISSE e ainda não foi respondido.
  //    Handoff, opt-out e urgência leem daqui: são coisas que não podem passar
  //    despercebidas só porque chegaram na segunda mensagem de uma rajada, que o
  //    drain coalesce no job da primeira.
  const mensagemDoJob =
    currentInboundText ?? latestInboundSignal(openingContext.context.messages);
  // (C01, -c01.5) Sem as respostas de formulário (`semRespostasDeFormulario`).
  const inboundsPendentes = inboundsNaoRespondidos(semRespostasDeFormulario(openingContext.context.messages));
  // (C01, -c01.15) Com a passagem desligada, o pedido de uma pessoa não silencia: o caso
  // abre aqui, antes do modelo, e o turno segue com este bloco no contexto.
  // (C01, -c01.34) Retorno pedido pela equipe com passagem combinada: a resposta do lead à pergunta
  // fixa de passagem (`perguntaDaPassagem`) é decidida aqui, antes do modelo e do pedido genérico de
  // pessoa. Aceite abre o caso; a conversa só passa à pessoa no fim do turno, com o recibo do aviso
  // fixo (`concluirPassagemCombinada`). Recusa encerra o combinado; dúvida pede confirmação.
  const escopoDoRetorno = { organizationId: tenantId, contactId: leadId, conversationId: input.conversationId };
  const marcaDoRetorno =
    !preview && input.inboundMessageId !== undefined && agentConfig !== null && agentConfig.casesEnabled
      ? await lerMarcaDoRetorno(pool, escopoDoRetorno, clock())
      : null;
  const respostaAoRetorno: EstadoDaResposta = marcaDoRetorno
    ? await lerRespostaAoRetorno(pool, escopoDoRetorno, marcaDoRetorno)
    : 'sem_oferta';
  // O primeiro nome da pessoa combinada entra no alvo do portão de promessa (ver `send_message`).
  const nomeDaPassagemCombinada = marcaDoRetorno?.transferir_para_nome ? marcaDoRetorno.transferir_para_nome.trim().split(/\s+/).slice(0, 1) : [];
  let passagemCombinada = 'nenhuma' as 'nenhuma' | 'caso_aberto' | 'concluida';
  let casoDaPassagemAbertoEm: string | null = null;
  if (marcaDoRetorno && respostaAoRetorno === 'recusa') {
    await tirarMarcaDoRetorno(pool, escopoDoRetorno, marcaDoRetorno.retorno_id);
    runLog.info('retorno da equipe: cliente recusou a passagem', { retorno_id: marcaDoRetorno.retorno_id });
  } else if (marcaDoRetorno && respostaAoRetorno === 'aceite' && agentConfig !== null) {
    const pessoa = marcaDoRetorno.transferir_para_nome!;
    casoDaPassagemAbertoEm = clock().toISOString();
    const caso = await openCase(
      pool,
      { tenantId, conversationId: input.conversationId, agentId: agentConfig.agentId },
      {
        title: `Cliente aceitou falar com ${pessoa}`,
        summary: `Retorno pedido${marcaDoRetorno.pedido_por_nome ? ` por ${marcaDoRetorno.pedido_por_nome}` : ' pela equipe'}: "${marcaDoRetorno.o_que_perguntar}". Resposta do cliente: "${inboundsPendentes.join(' / ').slice(0, 400)}".`,
        blocker: `Combinado com a equipe: ${pessoa} continua esta conversa.`,
        contextSnapshot: {
          contact_name: openingContext.context.contact.name,
          last_messages: openingContext.context.messages.slice(-5).map((m) => ({ direction: m.direction, body: m.body })),
        },
        kind: 'outro',
      },
    );
    if (!caso.ok && caso.error.code !== 'case_already_open') throw new Error(`retorno da equipe: caso da passagem não abriu (${caso.error.code})`);
    passagemCombinada = 'caso_aberto';
    runLog.info('retorno da equipe: cliente aceitou; caso aberto antes do aviso', { retorno_id: marcaDoRetorno.retorno_id });
  }

  let blocoDoPedidoDePessoa = '';
  const pediuPessoa =
    !preview &&
    passagemCombinada !== 'caso_aberto' &&
    inboundsPendentes.some(
      (texto) =>
        detectHumanHandoffRequest(texto) ||
        (agentConfig !== null && matchesHandoffKeyword(texto, agentConfig.handoffKeywords)),
    );
  if (pediuPessoa && semPassagem) {
    const caso = await abrirCasoDoPedidoDePessoa(
      pool,
      { tenantId, leadId, conversationId: input.conversationId, agentId: agentConfig?.agentId ?? null },
      { pendentes: inboundsPendentes, log: runLog },
    );
    blocoDoPedidoDePessoa = BLOCO_DO_PEDIDO_DE_PESSOA_SEM_PASSAGEM;
    runLog.info('pedido de uma pessoa com a passagem desligada: caso aberto e o turno segue com a IA', {
      kind: liveJob().kind,
      caso_ja_aberto: caso.jaHavia,
    });
  } else if (pediuPessoa) {
    const aviso = await avisarLeadDaEscalacao(pool, avisoDaEscalacao().ids, {
      ...avisoDaEscalacao().base,
      motivo: 'pediu_humano',
    });
    // `inboundsPendentes` JÁ está em memória (linha acima): a fala literal do
    // cliente entra no briefing a custo zero. É a diferença entre quem assume
    // ler "o cliente pediu uma pessoa" e ler o que ele de fato escreveu.
    const briefing = montarBriefingDaPassagem({
      checkpoint: previous,
      pendentesDoCliente: inboundsPendentes,
      motivo: { codigo: 'requested_human' },
    });
    await performHumanHandoff(
      pool,
      { tenantId, leadId, conversationId: input.conversationId },
      {
        reason: 'requested_human',
        conversationSummary: briefing.body,
        passagem: { origem: 'pedido_explicito', motivoCodigo: 'requested_human', briefing },
        avisoAoLead: aviso,
        log: runLog,
      },
    );
    runLog.info('handoff humano acionado por pedido explícito do lead (detecção determinística)', {
      kind: liveJob().kind,
      lead_avisado: aviso.avisado,
    });
    return; // bot silencia: o aviso já saiu, e nada mais sai neste turno
  }

  // F4-07: STOP AMBÍGUO ("para de me mandar isso", "não quero mais receber", "me tira da
  // lista", ou a palavra-chave STOP/PARAR/SAIR sozinha). Detecção CONSERVADORA — na dúvida
  // é STOP: o bot silencia JÁ (sem LLM, sem envio) via o MESMO mecanismo durável do handoff
  // (bot_silenced_until='infinity', que SOBREVIVE à leitura do CRM que sobrescreve o cache
  // is_opted_out) e escala à inbox para o humano confirmar o opt-out real (is_blocked) no
  // CRM. Cancela os follow-ups agendados de tabela. Nada disso reverte (regra dura nº 2).
  if (!preview && inboundsPendentes.some((texto) => detectAmbiguousOptOut(texto))) {
    // O aviso daqui NÃO fala em atendente — quem pediu para parar não quer ouvir
    // sobre atendimento (`textoDoAviso`, motivo `suspeita_de_opt_out`). Ele
    // CONFIRMA a parada, que é o padrão de mensageria para um opt-out, e diz que
    // uma pessoa vai conferir. Sair calado deixaria a pessoa sem saber se o
    // pedido dela foi ouvido — e ela pediu justamente para ser ouvida.
    const aviso = await avisarLeadDaEscalacao(pool, avisoDaEscalacao().ids, {
      ...avisoDaEscalacao().base,
      motivo: 'suspeita_de_opt_out',
    });
    const briefing = montarBriefingDaPassagem({
      checkpoint: previous,
      pendentesDoCliente: inboundsPendentes,
      motivo: { codigo: 'suspected_optout' },
    });
    await performHumanHandoff(
      pool,
      { tenantId, leadId, conversationId: input.conversationId },
      {
        reason: 'suspected_optout',
        conversationSummary: briefing.body,
        inboxTitle: 'Suspeita de opt-out — confirmar bloqueio do contato no CRM',
        passagem: { origem: 'opt_out_provavel', motivoCodigo: 'suspected_optout', briefing },
        avisoAoLead: aviso,
        log: runLog,
      },
    );
    runLog.info('possível opt-out detectado no inbound — bot silenciado e escalado ao humano', {
      kind: liveJob().kind,
      lead_avisado: aviso.avisado,
    });
    return; // bot silencia: a confirmação já saiu, e nada mais sai neste turno
  }
  // (C01, -c01.3, rodada 3) Nenhum desvio determinístico disparou: a escolta da
  // preparação pode mandar a frase de espera sem conferir a suspeita de opt-out.
  marca.desviosConferidos = true;

  // (C01, -c01.5) GANCHO ANTES DO TURNO (`gancho-antes-do-turno.ts`): um serviço de fora
  // decide, antes do roteiro e do modelo, se o turno segue (com campos gravados no card e
  // o resumo do formulário no lugar do texto neutro) ou se ele mesmo responde o cliente.
  // Sem `AGENT_PRE_TURN_HOOK_URL` o knob não existe e nada aqui roda. Falha do gancho =
  // o turno segue para o modelo, como antes.
  const gancho = deps.knobs.ganchoAntesDoTurno;
  if (gancho !== undefined && !preview && liveJob().kind === 'inbound_turn' && !optedOutThisTurn) {
    const desfechoDoGancho = await rodarGanchoAntesDoTurno({
      pool,
      log: runLog,
      config: gancho,
      job: liveJob(),
      tenantId,
      contactId: leadId,
      conversationId: input.conversationId,
      channelSessionId: input.channelSessionId,
      inboundMessageId: input.inboundMessageId ?? null,
      agentId: agentConfig?.agentId ?? null,
      ...(agentOperation !== undefined ? { agentOperation } : {}),
      etiquetasDoContato: openingContext.context.contact.tags,
      channel: liveChannel(),
      optedOutThisTurn,
      // (C01, -c01.15) `passar_a_equipe` com a passagem desligada abre caso e não silencia.
      ...(semPassagem ? { passagemDesligada: true } : {}),
      ...(lgpd !== undefined ? { lgpd } : {}),
      ...(deps.knobs.disclosureMode !== undefined ? { disclosureMode: deps.knobs.disclosureMode } : {}),
      now: clock,
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
    });
    if (desfechoDoGancho.fim) return; // o gancho respondeu o cliente: sem modelo e sem fail-safe
    // (C01, -c01.15) `seguir` com `enviar_antes`: o que saiu entra no histórico que o modelo lê.
    if (desfechoDoGancho.enviadasAntes !== undefined)
      acrescentarEnviadasAntesNoContexto(openingContext.context.messages, desfechoDoGancho.enviadasAntes, fusoDaOrg);
    if (desfechoDoGancho.camposDoCard !== undefined) {
      const projecao = projetarCamposDoCard(desfechoDoGancho.camposDoCard, desfechoDoGancho.ordemDoFunil);
      const campos = projecao.campos;
      openingContext.context.campos_do_card_leitura = 'lido';
      if (projecao.vazios.length) openingContext.context.campos_do_card_vazios = projecao.vazios;
      else delete openingContext.context.campos_do_card_vazios;
      if (projecao.omitidos.length || projecao.truncados.length) {
        openingContext.context.campos_do_card_limites = {
          omitidos: projecao.omitidos,
          truncados: projecao.truncados,
          orientacao: 'O resumo está incompleto. Consulte o negócio antes de usar esses campos; campo omitido não é resposta ausente.',
        };
      } else delete openingContext.context.campos_do_card_limites;
      if (Object.keys(campos).length > 0) openingContext.context.campos_do_card = campos;
      else delete openingContext.context.campos_do_card;
    }
    if (desfechoDoGancho.resumo !== undefined) {
      const { resumo } = desfechoDoGancho;
      trocarResumoNoContexto(openingContext.context.messages, { sentAt: resumo.sentAt, resumo: resumo.texto }, fusoDaOrg);
      if (resumo.mensagemId === input.inboundMessageId) currentInboundText = resumo.texto;
    }
  }
  // (C01, -c01.6) A reconsulta pedida pelo gancho não tem mensagem nova do cliente: o
  // modelo nunca responde nela (nem com o gancho em falha, nem num turno em que o
  // gancho não roda): responderia de novo ao que já foi respondido.
  // Na prévia (tela Testar, rascunho do modo assistido) não há job: `liveJob()` lançaria.
  if (!preview && eReconsultaDoGancho(liveJob().payload)) {
    runLog.info('reconsulta do gancho encerrada sem o modelo', { kind: liveJob().kind });
    return;
  }

  // ROTEIRO DE ATENDIMENTO (módulo opcional `fluxos_atendimento`, #1130). Entra
  // AQUI, depois de tudo que silencia o turno — handoff humano, pausa, pedido de
  // humano, opt-out ambíguo — e nunca para contato bloqueado. Na prova prática,
  // o roteiro começava antes dessas travas e abria para quem pedira para parar.
  // Chave desligada: `null` sem consulta nenhuma. Ver `roteiro-no-turno.ts`.
  const roteiro =
    !preview && liveJob().kind === 'inbound_turn' && !optedOutThisTurn
      ? await prepararRoteiroDoTurno(
          {
            pool,
            moduloLigado: () => moduloLigadoComMemo(deps.crmCfg.supabase, 'fluxos_atendimento'),
            validar: (args) =>
              validarRespostaDoFluxo(
                pool,
                deps.llmCfg,
                { tenantId, leadId, jobId: liveJob().id },
                args,
                { registry: deps.registry, log: runLog, aux: argsAux(undefined) },
              ),
            log: runLog,
          },
          {
            organizationId: tenantId,
            contactId: leadId,
            conversationId: input.conversationId,
            texto: currentInboundText,
            messageId: input.inboundMessageId ?? null,
            flowPointerDoRoteador: 'flowPointerId' in routed ? (routed.flowPointerId ?? null) : null,
            mensagens: openingContext.context.messages.slice(-6).map((m) => ({
              de: m.direction === 'inbound' ? ('cliente' as const) : ('loja' as const),
              texto: m.body,
            })),
          },
        )
      : null;

  // F3-07: compaction + flush pré-compaction. Quando o histórico cresce além do limiar,
  // o FLUSH grava as notas duráveis (lead_notes) e a compaction resume a conversa com o
  // modelo BARATO; o resumo compactado entra no lugar do rolling summary e o transcript
  // integral é trocado por uma cauda recente sob orçamento (regra de cache 15). O rolling
  // summary DURÁVEL segue vindo do checkpoint de fechamento; aqui ele só alimenta o prompt.
  //
  // (C01, -c01.3, rodada 2) A FALHA DA PREPARAÇÃO NA ÚLTIMA TENTATIVA. O flush e a
  // compactação chamam o provedor antes do corpo do turno, e o `catch` da última
  // tentativa (item 1c-i) só cobria o corpo: o prazo vencido de uma delas levava o job a
  // 'dead' sem caso, sem frase de espera e sem passagem (achado 1 da 1ª revisão
  // adversarial da -c01.3). Na última tentativa a falha fica guardada, a preparação
  // termina com o histórico cru (o mesmo de quando a compactação não dispara) e o erro
  // ORIGINAL sobe na primeira linha do corpo, onde o `catch` confere as guardas de
  // sempre: lease e o que a fila cancela ou adia (`falhaEsgotaAsTentativas`), envios
  // anteriores, passagem, turno descartado, turno que fala com o lead. Antes da última
  // tentativa nada muda: o erro sobe daqui e a fila re-tenta. As outras chamadas de
  // modelo da preparação (o roteador e o roteiro) já seguem sem elas quando falham.
  const preparacao: { falha: { erro: unknown } | null } = { falha: null };
  const adiarFalhaDaUltimaTentativa = (err: unknown): null => {
    if (preview || !falhaEsgotaAsTentativas(liveJob(), err)) throw err;
    preparacao.falha = { erro: err };
    runLog.warn('preparação do turno falhou na última tentativa — a falha sobe no corpo do turno', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    });
    return null;
  };
  let effectivePrevious = previous;
  let effectiveContext = openingContext.context;
  if (deps.knobs.compaction !== undefined) {
    const compacted = await maybeCompact(
      pool,
      deps.llmCfg,
      { tenantId, leadId: leadId || null, jobId: job?.id },
      {
        context: openingContext.context,
        previousSummary: previous?.rolling_summary ?? '',
        // A compactação é o QUARTO call site da mesma regra, e o #151 só cobriu
        // três: ela também pedia o modelo do agente ao provider default da org.
        // Mesmo 404, mesma morte de turno — só que num caminho que roda quando a
        // conversa já é longa, ou seja, mais tarde e com menos gente olhando.
        knobs: { ...deps.knobs.compaction, ...argsAux(deps.knobs.compaction.model) },
        notesIndexMaxTokens: deps.knobs.notesIndexMaxTokens,
      },
      {
        registry: deps.registry,
        log: runLog,
        ...(preview
          ? {
              noteSink: (note: { headline: string; body: string }) => {
                (preview.notes ??= []).push(note);
              },
            }
          : {}),
      },
    ).catch(adiarFalhaDaUltimaTentativa);
    if (compacted !== null) {
      // Só o rolling_summary é sobrescrito (o resumo compactado carrega compromissos/
      // objeções/estágio/dados pessoais planificados). O `previous` sintético do 1º
      // turno com histórico importado é local — nunca persistido; o fechamento grava o
      // checkpoint real.
      const base: LeadCheckpointRow = previous ?? {
        id: '',
        seq: '0',
        organization_id: tenantId,
        contact_id: leadId,
        job_id: null,
        created_at: new Date(),
        commitments: [],
        objections: [],
        next_action: null,
        rolling_summary: '',
        // Este `previous` é sintetizado a partir de histórico IMPORTADO — não
        // houve turno nosso, logo ninguém declarou nada. `null` é o valor
        // honesto; um objeto vazio afirmaria uma avaliação que não aconteceu.
        declaracao: null,
      };
      effectivePrevious = { ...base, rolling_summary: renderCompactedSummary(compacted) };
      effectiveContext = {
        ...openingContext.context,
        messages: trimTranscriptToBudget(
          openingContext.context.messages,
          deps.knobs.compaction.transcriptMaxTokens,
        ),
      };
    }
  }

  // Índice da memória durável do lead (F3-05) — headlines dentro do orçamento fixo,
  // injetado no SUFIXO da abertura (não invalida o prefixo cacheável F2-17). Montado
  // DEPOIS do flush (F3-07) para que as notas gravadas neste turno já entrem no índice.
  //
  // (C01, -c01.3, rodada 3) As leituras auxiliares abaixo (o índice de notas, os
  // compromissos, a origem e a contagem de notas do log) DEGRADAM com aviso no log em vez de
  // derrubar o turno: sem elas o turno ainda responde, e o texto degradado diz ao modelo
  // que a leitura faltou — "sem notas" ou "sem compromisso" seria afirmar uma ausência
  // que ninguém mediu. Antes, um `statement_timeout` numa delas na última tentativa
  // levava o job a 'dead' com o lead mudo (achado 2 da 2ª revisão adversarial da -c01.3).
  // Desde a 1.86 elas correm juntas (autor); cada uma degrada sozinha.
  const leituraQueDegrada = <T>(oQue: string, degradado: T) => (err: unknown): T => {
    runLog.warn(`${oQue} não lido — o turno segue sem ele`, {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return degradado;
  };
  // As três leituras abaixo só dependem do flush, não umas das outras: correm juntas.
  //
  // ⚠️ `leadId` AQUI É O CONTATO (`leadIdDoJob = job.contact_id`, e o comentário
  // de `get-lead-context.ts:193` diz o mesmo). Passar essa variável para um
  // parâmetro chamado `contactId` é correto pelo VALOR; o nome é que mente, e é
  // o que a issue #509 conserta. Não troque por um `lead_id` "mais coerente".
  const [notesIndexBlock, compromissosBlock, origemBlock, noteIdRows] = await Promise.all([
    preview
      ? (preview.notes ?? []).map((n) => n.headline + ': ' + n.body).join('\n')
      : buildNotesIndexBlock(pool, tenantId, leadId, deps.knobs.notesIndexMaxTokens).catch(
          leituraQueDegrada('índice de notas do lead', INDICE_DE_NOTAS_NAO_LIDO),
        ),
    preview?.kind === 'sandbox'
      ? ''
      : buildCompromissosBlock(pool, tenantId, leadId, new Date()).catch(
          leituraQueDegrada('compromissos do contato', COMPROMISSOS_NAO_LIDOS),
        ),
    // (C01) A origem do contato (bloco do autor, 1.86) também degrada: sem ela, o bloco some.
    preview ? '' : buildOrigemBlock(pool, tenantId, leadId, new Date()).catch(leituraQueDegrada('origem do contato', '')),
    preview
      ? null
      : pool
          .query<{ id: string }>(
            'select id from lead_notes where organization_id = $1 and contact_id = $2 order by created_at',
            [tenantId, leadId],
          )
          .then((r) => r.rows, leituraQueDegrada('contagem das notas do lead (log)', null)),
  ]);
  // Observabilidade da memória (Fase 2A): SÓ ids/contagens no log — headline/corpo
  // são PII e nunca saem do prompt. Prova auditável de que a memória durável do
  // lead entrou no contexto DESTE turno.
  if (noteIdRows !== null) {
    runLog.info('memória do lead injetada no turno', {
      checkpoint_seq: effectivePrevious?.seq ?? null,
      notes_count: noteIdRows.length,
      note_ids: noteIdRows.map((r) => r.id),
    });
  }

  // F4-07: STOP no CRM detectado no turno → cancela TODOS os follow-ups agendados do lead
  // (não só o job atual). O stopGate já veta ESTE turno; o cancel garante que nenhum cron
  // futuro dispare em vão (opt-out irrevogável, regra dura nº 2). Idempotente — reusa o
  // cancel compartilhado com o handoff (F4-06).
  if (!preview && optedOutThisTurn) {
    const canceled = await cancelPendingCronsForLead(pool, tenantId, leadId);
    if (canceled > 0) {
      runLog.info('opt-out detectado no turno — follow-ups agendados cancelados', { canceled });
    }
  }

  // Estado do RUN — vive só neste closure (isolamento por construção, acc 3).
  //
  // (C01) A posição continua de onde o canal já aceitou. A cada execução do
  // mesmo job (reaper, retry) `seq` recomeçava em 0: a primeira bolha nova caía
  // na posição da primeira antiga e era descartada como `already_sent` (C54).
  // O ledger reconcilia os recibos pendentes e devolve a maior posição aceita.
  //
  // (C01) Dois números, não um: `posicao` é a dica de posição do próximo recibo no
  // ledger; `seq` é quantas mensagens o cliente recebeu (ou vai receber) deste job —
  // o que conta no teto do turno, nos "já falei neste turno" e no que resta para
  // bolhas e fotos. Quando eram o mesmo número, a posição 1 'failed' com as 2 e 3
  // aceitas valia "3 enviadas" e a re-execução recusava por teto antes de consultar
  // o ledger: a primeira mensagem ficava sem entrega (achado 1 da terceira revisão
  // adversarial). O preview não tem job: parte do zero.
  const estadoInicial = preview
    ? { posicao: 0, enviadas: 0, pendentes: [], falhadas: [] }
    : await estadoInicialDoJob(pool, { tenantId, jobId: liveJob().id });
  let posicao = estadoInicial.posicao;
  let seq = estadoInicial.enviadas;
  // (C01, -c01.3, rodada 2) O lead tem resposta deste job? `seq` é o contador do TETO e
  // conta também o envio que não chegou ('failed', 'unavailable'): como evidência de
  // resposta, ele barrava o fail-safe do turno sem resposta com o lead mudo (achado 2 da
  // 1ª revisão adversarial da -c01.3). A evidência é outra: o que a execução anterior
  // deixou aceito ou com o canal (`enviadas`: aceitas e pendentes que o canal vai
  // entregar) e, nesta execução, o que o canal aceitou ou segura (`sent`, `queued`,
  // `already_sent`). `blocked` também conta, como contava em `seq`: é o opt-out
  // irrevogável, e a frase de espera não vai a quem pediu para parar.
  let leadTemResposta = estadoInicial.enviadas > 0;
  // (C01, -c01.3, rodada 3) A mesma evidência com o desfecho (`RespostaAoLead`): não
  // nula exatamente quando `leadTemResposta` é verdadeira — as duas mudam juntas, em
  // `registrarRespostaAoLead`. É o que a passagem pedida pelo modelo grava como aviso
  // quando não manda o próprio (`avisoPelaRespostaDoTurno`).
  let respostaAoLead: RespostaAoLead | null =
    estadoInicial.enviadas > estadoInicial.pendentes.length
      ? 'aceita'
      : estadoInicial.pendentes.length > 0
        ? 'na_fila'
        : null;
  const registrarRespostaAoLead = (kind: ChannelSendResult['kind']): void => {
    if (kind === 'failed' || kind === 'unavailable') return;
    leadTemResposta = true;
    if (kind === 'sent' || kind === 'already_sent') respostaAoLead = 'aceita';
    else if (kind === 'queued') respostaAoLead = respostaAoLead === 'aceita' ? 'aceita' : 'na_fila';
    else respostaAoLead ??= 'bloqueada';
  };
  // (C01, rodada 7) As posições que a execução anterior deixou com recibo 'failed',
  // por ordem. Cada envio FÍSICO desta execução recebe a primeira delas como dica de
  // posição, em vez de `posicao + 1`, e o ledger a rotaciona como sempre rotacionou
  // o 'failed' no replay por posição; ocupada, sai da lista. Sem isto a mensagem
  // regenerada nascia noutra posição e o 'failed' ficava no job para sempre: o
  // follow-up por IA, que exige todos os recibos aceitos, nunca concluía o passo
  // (achado 2 da sexta revisão adversarial). O conteúdo já conhecido (`already_sent`,
  // retomada de pendente) não ocupa a posição: ela espera o próximo envio novo.
  const falhadas = [...estadoInicial.falhadas];
  // (C01) As chaves já contadas em `seq`. Começa pelos recibos pendentes que a
  // recuperação contou (o canal os segura e vai entregar). Quando a re-execução
  // retoma um deles pela mesma chave (`findPendente`) e o canal devolve `sent` ou
  // `queued`, é a MESMA mensagem: não conta de novo. Contava, e com teto 3, foto 1
  // aceita e foto 2 pendente, a re-execução chegava a 3 com duas mensagens e omitia
  // a foto 3 devolvendo sucesso (achado 1 da quarta revisão adversarial). O mesmo
  // vale dentro da execução: uma chave conta uma vez; `unavailable` não tem chave e
  // conta como sempre contou.
  const contadas = new Set<string>(estadoInicial.pendentes);
  const contaNoTeto = (resultado: ChannelSendResult): boolean => {
    if (resultado.kind === 'unavailable') return true;
    if (contadas.has(resultado.idempotencyKey)) return false;
    contadas.add(resultado.idempotencyKey);
    return true;
  };
  // (C01, rodada 6) As chaves pendentes da recuperação que ESTA execução ainda não
  // retomou. Enquanto houver uma, o teto cheio não recusa o envio de cara: a
  // ferramenta pergunta ao ledger se o conteúdo é retomada e só recusa o que for
  // novo (ver `recusaPorTeto`). Esvaziada, o teto cheio volta a recusar sem consulta.
  const porRetomar = new Set<string>(estadoInicial.pendentes);
  // (C01) As URLs que a base da empresa devolveu NESTE turno (resultado de
  // `crm_query_external_data` e, desde a rodada 2 da -c01.3, de `search_knowledge`).
  // A trava "link permitido" as libera; o gate de vocabulário interno libera a ocorrência
  // exata de cada uma — e só ela: o link de vídeo legítimo carrega um UUID.
  const urlsDaBase = new Set<string>();
  const ofertasConsultadasC01: OfertaConsultadaC01[] = [];
  // (C01, -c01.39) Pedido 8: o link da oferta e o preço da consulta aceitos neste turno, na
  // mesma bolha ou em bolhas separadas.
  let linkDaOfertaAceito = false;
  let precoAceito = false;
  const politicaMatricula = preview ? { enabled: false as const } : await lerPoliticaMatricula(pool, tenantId);
  const paginasMatricula = new Set<string>();
  // (C01) Biblioteca de imagens: política da organização lida uma vez por turno (desligada,
  // nada muda) e as páginas que a consulta à base desta resposta devolveu. Acompanhamento
  // automático fica de fora; a prévia continua simulável.
  const imagensDaOrg = await politicaDoTurno(
    { preview: preview !== undefined, resposta: () => eTurnoDeResposta(liveJob()) },
    () => lerPoliticaDeImagens(pool, tenantId),
  );
  const paginasDaResposta: PaginaConsultada[] = [];
  const politicaDeVideoDoTurno = preview ? null : await lerPoliticaDeVideo(pool, tenantId);
  const telefoneDoContato = (imagensDaOrg.enabled || politicaDeVideoDoTurno?.enabled) && leadId
    ? await pool.query<{ phone_number: string | null }>(
        'select phone_number from contacts where organization_id = $1 and id = $2', [tenantId, leadId],
      ).then((r) => telefoneE164(r.rows[0]?.phone_number), () => null)
    : null;
  // A ênfase do card contra a da consulta, lida na hora da escolha; ilegível (`false`) = sem imagem.
  const lerEnfaseDoCard = (): Promise<string | null | false> =>
    leadId ? lerCardDoContato(pool, tenantId, leadId).then(enfaseDoCard, () => false as const) : Promise.resolve(null);
  const videosConsultadosC01: VideoConsultadoC01[] = [];
  // (C01, -c01.7) O que as ferramentas de CONSULTA devolveram neste turno — as URLs e os
  // valores (em centavos) que a trava "link e valor de ferramenta" libera. As de consulta
  // são a base externa (`FERRAMENTA_DA_BASE`), a base RAG (`search_knowledge`) e a
  // referência de skill (`read_skill_reference`). Ficam de fora, de propósito, as que
  // devolvem o que o cliente ou o próprio modelo escreveu (`get_lead_context`, com o
  // histórico; `get_lead_note`, com a nota que o modelo gravou) e as de envio (o erro do
  // `send_message` repete o link vetado por outras travas): por elas, o número que o
  // cliente citou ou o link que o modelo inventou sairia como se viesse da base.
  const urlsDaConsulta = new Set<string>();
  const valoresDaConsulta = new Set<number>();
  // (C01, G3) Só URLs literais da reentrada humana confirmada. Nunca usar
  // registrarConsulta no corpo do caso: isso também autorizaria valores.
  if (job?.kind === 'case_reply_turn' && input.respostaDoCaso) {
    try {
      for (const url of await lerLinksDaRespostaDoCaso(pool, {
        tenantId, contactId: leadId, conversationId: input.conversationId, jobId: job.id,
        respostaDoCaso: input.respostaDoCaso,
      })) {
        urlsDaBase.add(url);
        urlsDaConsulta.add(url);
      }
    } catch {
      runLog.warn('G3: resposta humana não pôde ser conferida; nenhuma URL do caso foi autorizada');
    }
  }
  const registrarConsulta = (resultado: unknown): void => {
    for (const url of urlsNoResultado(resultado)) urlsDaConsulta.add(url);
    valoresNoResultado(resultado, valoresDaConsulta);
  };
  // (C01, -c01.8) Os textos afirmáveis que a base EXTERNA devolveu neste turno (a linha com
  // o texto para o cliente e a marca de afirmar verdadeira — `texto-afirmavel.ts`): o
  // trecho exato deles passa pela trava `valor_em_dinheiro`. Só a base externa, e só a
  // consulta sem erro: nem a base RAG, nem o histórico, nem as notas.
  const textosAfirmaveis = new Set<string>();
  // (C01, CRM-089 D4) Os textos afirmáveis da base externa deste turno para a trava
  // semântica de promessa: o trecho exato deles não é vetado
  // (`promessa-e-texto-afirmavel.ts`). O mesmo mecanismo do de cima (só a base externa,
  // só a consulta sem erro), com a camada de promessa ligada e com QUALQUER assunto: a
  // lista de assuntos é da trava de dinheiro, que continua conferindo o valor.
  const textosAfirmaveisDaPromessa = new Set<string>();
  // (C01) O turno passou a uma pessoa (fail-safe de vocabulário interno): depois da
  // frase de espera NADA mais sai dele — nem send_message, nem send_template, nem a
  // pergunta do roteiro. Toda ferramenta de envio recusa com o mesmo erro, e o laço
  // do modelo para ao fim da etapa (`pararQuando`, na chamada do modelo): ele não
  // ganha outra etapa para tentar outra ferramenta (achado 2 da revisão adversarial).
  let passadoAoHumano = false;
  // (C01, -c01.15) Sem passagem, a trava é a mesma (nada mais sai no turno depois da frase),
  // mas a conversa não passou a ninguém: o ensino diz o que houve.
  const recusaPorPassagemAoHumano = () => ({
    ok: false as const,
    error: {
      code: 'turno_passado_ao_humano' as const,
      message: semPassagem
        ? RECUSA_DEPOIS_DA_VERIFICACAO
        : 'A conversa já passou a uma pessoa da equipe neste turno e o cliente já recebeu a frase de espera. ' +
          'NÃO envie mais nada — encerre o turno agora.',
    },
  });
  // (C01) O único caminho ao canal. `posicao` é a dica de posição do recibo (o
  // ledger pode acomodar o conteúdo noutra: já aceito, pendente retomado, colisão);
  // `seq` conta o que de fato saiu. `already_sent` é o ledger dizendo que ESTE
  // conteúdo já saiu numa execução anterior do job: não é mensagem física nova, não
  // ocupa posição e não conta no teto do turno. Qualquer outro desfecho conta — uma
  // vez por chave (`contaNoTeto`) — e o teto continua medindo o que o lead recebeu.
  //
  // (C01) E é aqui, no ponto comum imediatamente anterior ao envio físico — já sob
  // a serialização do número (a cadeia chama `send` dentro da transação com o
  // lock) —, que a passagem ao humano é RECONFERIDA: a trava no começo de cada
  // ferramenta não vê o fail-safe que outra ferramenta da MESMA etapa ligou
  // enquanto esta esperava consulta ou gate. Só a frase de espera passa, e só
  // quando quem a manda a marca (achado 3 da segunda revisão adversarial).
  const enviarPeloCanal = async (
    envio: Omit<Parameters<ChannelAdapter['send']>[0], 'seq'>,
    opcoes?: { fraseDeEspera?: boolean },
  ): Promise<ChannelSendResult> => {
    if (passadoAoHumano && opcoes?.fraseDeEspera !== true) throw new EnvioAposPassagemAoHumano();
    // (C01, rodada 7) A dica de posição: a primeira falhada da execução anterior, se
    // houver; senão a próxima depois da maior aceita.
    const falhada = falhadas[0];
    const origemOferta = !preview && leadId && envio.body && !opcoes?.fraseDeEspera
      ? await origemDaOfertaEnviadaC01(pool, tenantId, leadId, envio.body, ofertasConsultadasC01) : undefined;
    const origemVideo = !origemOferta && !preview && leadId && !opcoes?.fraseDeEspera
      ? await origemDoVideoEnviadoC01(pool, tenantId, leadId, input.conversationId, envio.body ?? '', envio.media, videosConsultadosC01) : undefined;
    const origemC01 = origemOferta ?? origemVideo;
    const resultado = await liveChannel().send({ ...envio, ...(origemC01 ? { c01Origin: origemC01 } : {}), seq: falhada?.seq ?? posicao + 1 });
    // (C01, -c01.3, rodada 3) A evidência de resposta é marcada logo depois do aceite,
    // antes de qualquer outra espera: se a consulta da posição falhada cair depois de
    // um `sent`, o `catch` da última tentativa já vê o lead respondido e não manda a
    // frase de espera numa conversa respondida (achado 3 da 2ª revisão do Codex).
    registrarRespostaAoLead(resultado.kind);
    if (resultado.kind !== 'already_sent') {
      if (falhada === undefined) posicao += 1;
      else if (await posicaoFalhadaFoiOcupada(pool, { tenantId, jobId: liveJob().id, ...falhada })) {
        falhadas.shift();
        if (falhada.seq > posicao) posicao = falhada.seq;
      }
      if (contaNoTeto(resultado)) seq += 1;
    }
    // (C01, rodada 6) A pendência da recuperação que esta chave retomou sai da lista.
    if (resultado.kind !== 'unavailable') porRetomar.delete(resultado.idempotencyKey);
    const marcas = marcasDoPrecoComLink(envio.body, origemOferta, resultado, preview !== undefined, valoresDaConsulta);
    linkDaOfertaAceito ||= marcas.link;
    precoAceito ||= marcas.preco;
    return resultado;
  };
  /**
   * (C01, -c01.3, rodada 3) O canal do aviso da passagem pedida pelo modelo: o aviso sai
   * pelo canal direto, na posição própria (`SEQ_DO_AVISO`), fora de `enviarPeloCanal` —
   * e o desfecho dele também é evidência de resposta ao lead.
   */
  const canalQueRegistraAResposta = (): ChannelAdapter => {
    const canal = liveChannel();
    return {
      channel: canal.channel,
      send: async (envio) => {
        const resultado = await canal.send(envio);
        registrarRespostaAoLead(resultado.kind);
        return resultado;
      },
      sessionHealth: (id) => canal.sessionHealth(id),
      capabilities: () => canal.capabilities(),
      costPerMessage: () => canal.costPerMessage(),
    };
  };
  /** (C01) O veto que a passagem ao humano devolve às ferramentas de envio (ensino da trava). */
  const vetoPorPassagemAoHumano = (trace: BeforeSendResult['trace'] = []): BeforeSendResult => ({
    status: 'vetoed',
    gate: 'turno_passado_ao_humano',
    code: 'turno_passado_ao_humano',
    message: recusaPorPassagemAoHumano().error.message,
    trace,
  });
  /**
   * (C01) A cadeia de envio (`runBeforeSend`) com a reconferência acima traduzida:
   * o envio barrado em `enviarPeloCanal` volta como veto `turno_passado_ao_humano`
   * — a cadeia já desfez a transação (nada gravado, lock solto) e a ferramenta o
   * trata como qualquer veto, com o mesmo erro de ensino da trava.
   */
  const cadeiaDeEnvio = async (cadeia: () => Promise<BeforeSendResult>): Promise<BeforeSendResult> => {
    try {
      const resultado = await cadeia();
      // (C01, rodada 5) A passagem GRAVADA pelo fail-safe arma o `stopGate`
      // (`force_human`, lido sob o lock): o envio que chega à cadeia depois dela
      // é vetado como `contato_bloqueado`, com o texto do opt-out — e o lead não
      // pediu para sair; o turno passou a uma pessoa. O ensino ao modelo é o da
      // passagem, o mesmo da reconferência abaixo. O veto em si fica: nada sai.
      if (passadoAoHumano && resultado.status === 'vetoed' && resultado.gate === 'stop') {
        runLog.warn('envio barrado pela trava da passagem gravada: o turno já passou a uma pessoa');
        return vetoPorPassagemAoHumano(resultado.trace);
      }
      return resultado;
    } catch (err) {
      if (err instanceof EnvioAposPassagemAoHumano) {
        runLog.warn('envio barrado no ponto comum: o turno já passou a uma pessoa (corrida entre ferramentas da etapa)');
        return vetoPorPassagemAoHumano();
      }
      throw err;
    }
  };
  // O que o modelo de fato mandou neste turno (depois da cadeia). A trava "a
  // pergunta saiu?" do roteiro de atendimento lê daqui.
  const corposEnviados: string[] = [];
  // DUPLICATA PRÓXIMA NO MESMO TURNO: a trava `near-dup.ts` guarda DUAS memórias.
  // `aceitos` = corpos de `send_message` que PASSARAM pela cadeia e foram aceitos
  // neste turno (o corpo PRÉ-cadeia, para comparar candidato contra candidato) —
  // a memória que a régua consulta para suprimir repetição (o defeito medido
  // em produção: 4 respostas a 1 pergunta, 3 vindas da correção do turno mudo).
  // Só conteúdos ACEITOS entram: um veto não é resposta. `emVoo` = candidatas cuja
  // cadeia ainda roda: fecha a corrida de tool calls paralelas do MESMO passo (o
  // SDK as executa juntas) — sem a reserva, todas passariam pela checagem antes de
  // qualquer envio registrar (#2996, item 6).
  const dupTrava = criarTravaDeDuplicata();
  // #1943: o turno foi DESCARTADO como obsoleto (guard `resposta_obsoleta`, #1940)
  // ainda no run — o cliente escreveu de novo enquanto o modelo pensava. Quando
  // ligada, NADA mais sai dele, nem a pergunta pendente do roteiro (que segue
  // feita para o turno da mensagem nova). Ver `perguntaDoRoteiroPodeSair`.
  let turnoDescartado = false;
  // TURNO MUDO: quantas vezes o modelo chamou `send_message` e se passou a conversa à
  // equipe. Os dois dizem que o silêncio foi decisão — só sem eles o motor pede a
  // correção do turno que terminou sem falar com o cliente (ver depois da chamada principal).
  let tentativasDeEnvio = 0;
  let passouParaAEquipe = false;
  // Teto de mensagens físicas por turno (F2-15b) — `seq` JÁ é a contagem certa: ele só
  // avança quando o envio de fato sai pro canal (send_message + send_template, bolhas
  // incluídas), nunca em veto de gate. Checar `seq` antes de tentar o próximo envio
  // barra o modelo sem gastar uma chamada de before-send à toa.
  const maxSendsPerTurn = deps.knobs.maxSendsPerTurn ?? DEFAULT_MAX_SENDS_PER_TURN;
  // (C01, -c01.3) As travas de envio que a organização ligou, lidas UMA vez por turno.
  // Falhou a leitura (ou JSON inválido): todas desligadas, com o aviso no log — a trava
  // é proteção a mais, não pode calar o agente. A prévia não as arma.
  const travasDaOrg = preview
    ? { travas: { ...TRAVAS_DESLIGADAS }, leituraFalhou: false }
    : await lerTravasDeEnvioDaOrg(pool, tenantId);
  if (travasDaOrg.leituraFalhou) {
    runLog.warn('travas de envio: leitura de organizations.settings falhou ou JSON inválido — todas desligadas');
  }
  // (C01, -c01.14) Consulte antes de enviar: só no agente ligado. As tabelas cobradas neste
  // turno: as de `todo_turno`, e as de `uma_vez_por_contato` que o contato ainda não teve
  // num turno anterior (lido UMA vez, aqui, antes de qualquer ferramenta deste turno).
  // Leitura que falha = aquela tabela fica sem cobrança no turno, com o aviso: a trava é de
  // estilo, e a resposta não pode esperar por ela.
  const consultaAntes = travasDaOrg.travas.consultaAntesDeEnviar;
  const tabelasCobradas: string[] = [];
  if (consultaAntes !== null && agentConfig !== null && leadId && consultaAntes.agentes.includes(agentConfig.agentId)) {
    for (const { tabela, cobrar } of consultaAntes.tabelas) {
      if (cobrar === 'todo_turno') {
        tabelasCobradas.push(tabela);
        continue;
      }
      try {
        const feita = await consultaJaFeitaComOContato(pool, {
          organizationId: tenantId,
          contactId: leadId,
          jobIdAtual: liveJob().id,
          tabela,
        });
        if (!feita) tabelasCobradas.push(tabela);
      } catch (err) {
        runLog.warn('trava consulta_antes_de_enviar: leitura das consultas do contato falhou — tabela sem cobrança no turno', {
          tabela,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
      }
    }
  }
  // (C01, -c01.3, item 3a) Os links já mandados nesta conversa, lidos uma vez, só com a
  // trava de link ligada. Leitura que falha (`null`) desarma a trava no turno, com aviso.
  const linksJaEnviados = travasDaOrg.travas.linkPermitido
    ? await lerLinksJaEnviados(pool, { tenantId, conversationId: input.conversationId })
    : null;
  if (travasDaOrg.travas.linkPermitido && linksJaEnviados === null) {
    runLog.warn('trava de link: leitura dos links já enviados falhou — trava desarmada neste turno');
  }
  // (C01, -c01.7) Os links e os valores das mensagens nossas já enviadas nesta conversa
  // (do agente, da equipe e do gancho, inclusive o botão de uma interativa), lidos uma
  // vez, só com a trava de link e valor ligada. Leitura que falha NÃO desarma esta trava
  // (ao contrário da de link): ela confere só com as consultas do turno e as URLs
  // fixas. Para link e dinheiro, segurar é melhor que soltar.
  const textosJaEnviados = travasDaOrg.travas.linkEValorDeFerramenta
    ? await lerTextosJaEnviados(pool, { tenantId, conversationId: input.conversationId })
    : null;
  if (travasDaOrg.travas.linkEValorDeFerramenta && textosJaEnviados === null) {
    runLog.warn(
      'trava de link e valor: leitura das mensagens já enviadas falhou — confere só com as consultas deste turno',
    );
  }
  const liberadoPelaConversa = linksEValoresDosTextos(textosJaEnviados ?? []);
  /**
   * O que a trava de link e valor libera AGORA: consultas do turno, conversa, o que já
   * saiu no turno e as URLs fixas. Sem `urlsDaBase`: ele guarda também o erro da base
   * externa (que repete o pedido do modelo); o que é consulta sem erro já está em
   * `urlsDaConsulta` (base externa e base RAG).
   */
  const linkEValorLiberado = (): LinkEValorArmado => {
    const doTurno = linksEValoresDosTextos(corposEnviados);
    const links = new Set([...liberadoPelaConversa.links, ...doTurno.links, ...travasDaOrg.travas.urlsFixas]);
    for (const url of urlsDaConsulta) links.add(normalizarLink(url));
    const valores = new Set([...liberadoPelaConversa.valores, ...doTurno.valores, ...valoresDaConsulta]);
    return { links, valores };
  };
  /** Os links liberados AGORA: os da base neste turno, os já enviados e os deste turno. */
  const linksLiberados = (): Set<string> => {
    const liberados = new Set(linksJaEnviados ?? []);
    for (const url of urlsDaBase) liberados.add(normalizarLink(url));
    for (const corpo of corposEnviados) for (const l of linksNoTexto(corpo)) liberados.add(normalizarLink(l));
    return liberados;
  };
  // (C01, -c01.3) Os contadores das travas de estilo (`TRAVAS_DE_ESTILO`), um por código,
  // por turno. No limite a trava fica desarmada pelo resto do turno.
  const vetosDeEstilo = new Map<string, number>();
  const estiloDesarmado = (codigo: string): boolean => (vetosDeEstilo.get(codigo) ?? 0) >= MAX_VETOS_DE_ESTILO;
  // (C01, -c01.8) O envio que uma trava de ESTILO vetou e que ainda espera a reescrita. Se
  // o laço acabar sem nova tentativa de envio (sem etapa: `max_steps`, consultas que gastaram
  // as etapas, teto de tokens), ele sai depois do laço com as travas de estilo desarmadas:
  // estilo nunca abre caso, nunca manda a frase de espera, nunca passa à equipe.
  let envioVetadoPorEstilo = null as {
    trava: string;
    entrada: { body: string; produto_codigo?: string; video_chave?: string };
  } | null;
  /**
   * (C01, -c01.3) O que o `send_message` arma em cada tentativa: as travas ligadas na
   * organização, com o que cada uma precisa saber do turno AGORA (quantas mensagens
   * ainda cabem), menos as de estilo já desarmadas no turno. (C01, -c01.14) `leitura`: as
   * tabelas cobradas cujo resultado NÃO estava no que o modelo leu ao escrever a mensagem
   * desta tentativa (sem ela, nada falta).
   */
  const travasArmadas = (leitura?: { consultasFaltando: readonly string[] }): TravasArmadas => ({
    ...(tabelasCobradas.length > 0 && !estiloDesarmado('consulta_antes_de_enviar')
      ? { consultaAntesDeEnviar: { faltando: leitura?.consultasFaltando ?? [] } }
      : {}),
    ...(travasDaOrg.travas.marcadorEntreColchetes ? { marcadorEntreColchetes: true as const } : {}),
    ...(travasDaOrg.travas.linkEValorDeFerramenta ? { linkEValorDeFerramenta: linkEValorLiberado() } : {}),
    ...(travasDaOrg.travas.linkPermitido && linksJaEnviados !== null
      ? {
          linkPermitido: {
            liberados: linksLiberados(),
            dominios: travasDaOrg.travas.dominiosLiberados,
          },
        }
      : {}),
    ...(travasDaOrg.travas.valorEmDinheiro ? { valorEmDinheiro: { textosAfirmaveis: [...textosAfirmaveis] } } : {}),
    ...(travasDaOrg.travas.umaPergunta && !estiloDesarmado('uma_pergunta')
      ? { umaPergunta: true as const }
      : {}),
    ...(travasDaOrg.travas.linguagemFormal && !estiloDesarmado('linguagem_formal')
      ? { linguagemFormal: true as const }
      : {}),
    // (C01, -c01.8) Com o divisor desligado, a trava confere o tamanho da mensagem inteira
    // (`texto_longo.max_caracteres`, padrão 700): uma mensagem por resposta.
    ...(travasDaOrg.travas.textoLongo && !estiloDesarmado('texto_longo')
      ? {
          textoLongo: {
            restantes: maxSendsPerTurn - seq,
            ...((agentConfig?.splitMessages ?? false)
              ? { maxChars: agentConfig?.splitMaxChars ?? 600 }
              : { maxChars: travasDaOrg.travas.textoLongoMaxCaracteres, semDivisor: true as const }),
            // (C01, -c01.15) Com o divisor, também o total da resposta (`texto-longo.ts`).
            maxTotal: travasDaOrg.travas.textoLongoMaxCaracteres,
            ...(travasDaOrg.travas.textoLongoPorBolhaSemUrls
              ? { porBolhaSemUrls: travasDaOrg.travas.textoLongoMaxCaracteres }
              : {}),
          },
        }
      : {}),
  });
  // (C01, rodada 6) O teto vale para intenção NOVA. Com ele cheio, a ferramenta de
  // envio recusa de cara — a menos que a recuperação tenha contado pendências que esta
  // execução ainda não retomou (`porRetomar`): então ela segue até saber se o conteúdo
  // já tem recibo neste job (`conhecido`) e só recusa o que for novo. Antes, a
  // pré-checagem recusava antes de consultar o ledger: com teto 3, 1 foto aceita e 2
  // fotos `queued` (`enviadas = 3`), as duas pendentes ficavam sem retomada para
  // sempre — e o vigia da sessão não as pega, porque foto sem legenda é `body` nulo,
  // que ele pula (achado 1 da quinta revisão adversarial).
  const tetoCheio = (): boolean => seq >= maxSendsPerTurn;
  const recusaPorTeto = () => ({
    ok: false as const,
    error: {
      code: 'max_sends_per_turn' as const,
      message:
        `você já enviou ${seq} mensagens neste turno (teto: ${maxSendsPerTurn}). ` +
        'NÃO envie mais nada agora — encerre o turno e espere a resposta do lead.',
    },
  });
  /** (C01) Uma mensagem física do envio: texto puro, ou foto com (ou sem) legenda. */
  type MensagemPlanejada = { body: string; media?: FotoParaEnvio | VideoParaEnvio; identidade?: string };
  /** (C01) Este conteúdo já tem recibo neste job (aceito, ou pendente a retomar)? O preview não tem job. */
  const conhecido = (envio: MensagemPlanejada & { template?: object; identidade?: string }): Promise<boolean> =>
    preview ? Promise.resolve(false) : conteudoRegistradoNoJob(pool, { tenantId, jobId: liveJob().id, ...envio });
  // (C01, rodada 6) O corpo com que a cadeia de envio COMEÇA é o texto do modelo com os
  // ajustes de estilo da organização (`runBeforeSend` os aplica antes dos gates, pelas
  // mesmas duas funções, fora de transação). Lidos uma vez por turno: é a régua da
  // identidade do envio no ledger (`identidadeDoEnvio`, `planejarRetomada`).
  const ajustesDeEstilo = (await lerAjustesDeEstiloDaOrg(pool, tenantId)).ajustes;
  const comoACadeiaComeca = (textoDoModelo: string): string => aplicarAjustesDeEstilo(textoDoModelo, ajustesDeEstilo);
  /**
   * (C01, rodada 6) A identidade de UMA mensagem física no ledger: o texto entregue SEM
   * a emenda da cadeia. A apresentação automática (`disclosureGate`, modo `inject`)
   * emenda a 1ª mensagem ao lead na frente do corpo, separada por linha em branco — e a
   * emenda depende de um estado que o próprio envio muda (haver envio aceito): na
   * re-execução do job, com o envio aceito, ela não acontece, o corpo entregue é outro,
   * e o hash do corpo entregue não reconhecia o recibo; a posição avançava e a resposta
   * saía de novo (achado 3 da quinta revisão adversarial). A emenda é o que `finalBody`
   * tem a mais que o corpo com que a cadeia começou (`antes`): fatiada em bolhas, vira
   * bolha própria (fica como está — não é texto do modelo, e a re-execução não a
   * regenera) ou abre a bolha única do teto e a legenda da foto, de onde sai. Sem
   * emenda, nada a declarar: a identidade é o corpo entregue, como sempre.
   */
  const identidadeDoEnvio = (corpo: string, finalBody: string, antes: string): { identidade?: string } => {
    if (finalBody === antes || !finalBody.endsWith(antes)) return {};
    const emenda = finalBody.slice(0, finalBody.length - antes.length);
    if (!corpo.startsWith(emenda) || corpo.length === emenda.length) return {};
    return { identidade: corpo.slice(emenda.length) };
  };
  // (C01, rodada 7) O `send` EXCLUSIVO da frase de espera: UMA mensagem, só o
  // `finalBody` que a cadeia validou — sem o plano da retomada, sem as fotos, sem
  // nada do corpo do modelo. O `send` do modelo (em `beforeSendArgs`, no
  // `send_message`) servia também à frase; com o teto cheio e uma pendência conhecida
  // ele mandava o plano da retomada: a cadeia validava a frase e saía o texto que
  // acabara de ser vetado, marcado como frase de espera, e a frase não saía (achado 1
  // da sexta revisão adversarial). A reconferência do ponto comum continua a mesma. A
  // identidade no ledger parte da frase (`deps.knobs.fraseDeEspera ??
  // FRASE_DE_ESPERA_PADRAO`, o mesmo `body:` que os fail-safes dão à cadeia), como a de
  // qualquer mensagem.
  // (C01, rodada 8) No escopo do turno, e não mais dentro do `send_message`: o
  // fail-safe do corte, que roda DEPOIS do laço do modelo, manda a frase pelo mesmo
  // `send`.
  const enviarFraseDeEspera = (finalBody: string): Promise<ChannelSendResult> => {
    corposEnviados.push(finalBody);
    return enviarPeloCanal(
      {
        tenantId,
        leadId,
        jobId: liveJob().id,
        jobClaim: claimOfJob(liveJob()),
        agentOperation,
        conversationId: input.conversationId,
        body: finalBody,
        ...identidadeDoEnvio(
          finalBody,
          finalBody,
          comoACadeiaComeca(fraseDoFailSafe),
        ),
      },
      { fraseDeEspera: true },
    );
  };
  /**
   * (C01, rodada 6) O plano do `send_message` com o teto cheio: as mensagens físicas
   * que `enviarComFotos` + `sendInBubbles` produziriam — a legenda na capa e as demais
   * fotos sem legenda; ou, quando o texto passa do teto de legenda, as bolhas do texto
   * e todas as fotos sem legenda —, separadas entre as que o ledger já conhece (saem:
   * retomada ou confirmação, pela mesma chave) e as novas (ficam de fora; o modelo é
   * avisado). As bolhas são as naturais: a conhecida mantém a divisão com que saiu.
   */
  const planejarRetomada = async (
    textoDoModelo: string,
    fotos: readonly FotoParaEnvio[],
    video?: VideoParaEnvio | null,
    imagem?: ImagemParaEnvio | null,
  ): Promise<{ conhecidas: MensagemPlanejada[]; novas: number }> => {
    // A identidade no ledger é o texto com que a cadeia começa (ajustes de estilo da
    // organização; a emenda da apresentação fica de fora): a mesma régua aqui.
    const texto = comoACadeiaComeca(textoDoModelo);
    const naturais = splitForSend(texto, agentConfig?.splitMessages ?? false, agentConfig?.splitMaxChars ?? 600);
    const bolhas: MensagemPlanejada[] = (naturais.length === 0 ? [texto] : naturais).map((body) => ({ body }));
    const [capa, ...demais] = fotos;
    const plano: MensagemPlanejada[] =
      video
        // (C01, -c01.12) As bolhas com o vídeo sem legenda entre a penúltima e a última (`ordemComVideo`).
        ? ordemComVideo(bolhas.map((b) => b.body)).map((b) =>
            b === null ? { body: '', media: video, identidade: IDENTIDADE_DA_LEGENDA_DO_VIDEO } : { body: b })
        : capa === undefined
        ? bolhas
        : texto.length <= LIMITE_DA_LEGENDA
          ? [{ body: texto, media: capa }, ...demais.map((media) => ({ body: '', media }))]
          : [...bolhas, ...fotos.map((media) => ({ body: '', media }))];
    const conhecidas: MensagemPlanejada[] = [];
    let novas = 0;
    // (C01) A imagem da página é a primeira mensagem física da resposta.
    if (imagem) plano.unshift({ body: '', media: imagem });
    for (const mensagem of plano) {
      if (await conhecido(mensagem)) conhecidas.push(mensagem);
      else novas += 1;
    }
    return { conhecidas, novas };
  };
  /**
   * (C01, rodada 6) O `send` do `send_message` com o teto cheio: manda só as mensagens
   * que o ledger já conhece — a retomada das pendentes e a confirmação das aceitas,
   * pela mesma chave —, na ordem, com o jitter anti-ban entre elas, e para no primeiro
   * desfecho que não é de sucesso. O que seria novo fica de fora, e o modelo é avisado
   * no resultado. `enviarComFotos` e `sendInBubbles` não servem aqui: sem vaga, mandam
   * o texto como bolha nova.
   */
  const enviarSoAsConhecidas = async (
    conhecidas: readonly MensagemPlanejada[],
    o: {
      enviar: (corpo: string, media?: FotoParaEnvio) => Promise<ChannelSendResult>;
      sleep: (ms: number) => Promise<void>;
      jitter: () => number;
    },
  ): Promise<ChannelSendResult> => {
    let ultimo: ChannelSendResult | undefined;
    for (const [i, mensagem] of conhecidas.entries()) {
      if (i > 0) await o.sleep(o.jitter());
      ultimo = await o.enviar(mensagem.body, mensagem.media);
      if (!OK_KINDS.has(ultimo.kind)) return ultimo;
    }
    // A pré-checagem só entra aqui com ao menos uma conhecida.
    if (ultimo === undefined) throw new Error('retomada sem mensagem conhecida');
    return ultimo;
  };
  const avisoDaRetomada = (novas: number): string =>
    `${novas} parte(s) nova(s) desta resposta NÃO saíram: o teto de mensagens do turno (${maxSendsPerTurn}) já estava cheio ` +
    'e só o que já estava a caminho do cliente foi retomado. NÃO envie mais nada agora — encerre o turno e espere a resposta do lead.';
  // F3-11: estágio que o MODELO confirmou via update_lead_state neste turno (a máquina
  // F2-10 é a única porta). Comparado com a sugestão do classificador no fim → divergência.
  let confirmedStage: LeadStage | null = null;
  // F4-04: a tabela de promessa versionada do tenant (F4-01), carregada uma vez para
  // correlacionar tentativa de promessa fora de tabela com o sinal de jailbreak — a
  // detecção NÃO depende do gate estar na cadeia default (a ordem final é da F4-08).
  const promiseTable = (await loadPromiseTable(pool, tenantId))?.table ?? null;
  // Falha fechada: sem saber o tipo da fonte, nenhum trecho de conhecimento prova
  // oferta, e a conferência de promessa age como agia antes das evidências.
  const fontesQueProvamOferta = await carregarFontesQueProvamOferta(
    pool,
    tenantId,
    agentConfig?.knowledgeSourceIds ?? [],
  ).catch((err: unknown) => {
    runLog.warn('tipos das fontes de conhecimento indisponíveis — nenhum trecho prova oferta', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return [];
  });
  const evidenciasComerciais = criarEvidenciasComerciaisDoTurno(fontesQueProvamOferta);
  const recuperarEvidencias = criarRecuperadorDeEvidencias(pool, {
    tenantId,
    fontes: fontesQueProvamOferta,
    registrar: evidenciasComerciais.registrarConhecimento,
    log: runLog,
  });
  // Gate 5 da cadeia (F4-02/F4-08): closure do classificador semântico com tenant/lead/job da
  // ROW do job fechados dentro (regra dura nº 1) — resolvido pelo seam agnóstico. undefined =
  // camada off (gate no-op). CUSTO: uma chamada de modelo POR ENVIO quando ligada.
  //
  // Memo POR CORPO e por evidências, por turno (`memoizarPorCandidata`): os
  // fail-safes de vocabulário e de promessa re-rodam a cadeia com o MESMO texto.
  //
  // (C01, CRM-089 D4) O trecho exato de um texto afirmável da base deste turno não é
  // vetado: com ele na mensagem, a classificação passa por
  // `classificarPromessaComTextoAfirmavel` (até duas chamadas: a mensagem inteira e,
  // se a promessa apontada estava no trecho da base, só o resto; nenhuma, se a mensagem
  // é só o texto da base). Sem texto afirmável, a mesma chamada de antes. Os textos
  // afirmáveis também crescem no turno: entram na chave do memo, com as evidências.
  const classificadorMemoizado = camadaLigada(
    camadas.promessa_semantica,
    deps.knobs.promiseSemantic?.enabled === true,
  )
    ? memoizarPorCandidata(
        (candidate: string) =>
          classificarPromessaComTextoAfirmavel(
            candidate,
            [...textosAfirmaveisDaPromessa],
            (texto: string) =>
              classifyPromise(
                pool,
                deps.llmCfg,
                { tenantId, leadId: leadId || null, jobId: job?.id },
                {
                  candidate: texto,
                  commercialEvidence: evidenciasComerciais.ler(texto),
                  conversationContext: montarContextoDaRevisao(
                    effectiveContext.messages, effectivePrevious?.rolling_summary,
                    (deps.clock?.() ?? new Date()).toISOString(), fusoDaOrg,
                  ),
                  // (C01, -c01.15) A lista dos textos aprovados lidos no turno: a paráfrase de
                  // um benefício dela não é promessa (`blocoDosTextosAprovados`).
                  aprovados: [...textosAfirmaveisDaPromessa],
                  ...argsAux(deps.knobs.promiseSemantic?.model),
                },
                { ...(deps.registry !== undefined ? { registry: deps.registry } : {}), log: runLog },
              ),
            runLog,
          ),
        // As evidências crescem entre o veto e o reenvio; o veredito de antes
        // da consulta não vale para a mesma frase depois dela.
        () => `${evidenciasComerciais.contexto()}\u0001${[...textosAfirmaveisDaPromessa].join('\u0001')}`,
      )
    : undefined;
  const semanticClassifier = classificadorMemoizado === undefined ? undefined : async (candidate: string) => {
    await recuperarEvidencias(candidate);
    return classificadorMemoizado(candidate);
  };
  // Conferência de fato (#2231): a TERCEIRA camada do before_send, depois da
  // F4-01/F4-02. A evidência é lida NA HORA (nasce no meio do turno) e a
  // chamada tem UMA requisição por turno fechada aqui: os re-runs dos
  // fail-safes reaproveitam o resultado em cache, sem pagar de novo.
  const conferirAfirmacoes = criarConferidorDeAfirmacoes(
    createAdminClient(),
    {
      organizationId: tenantId,
      conversationId: input.conversationId || null,
      contactId: leadId || null,
      agentId: agentConfig?.agentId ?? null,
      lerEvidencias: () => evidenciasComerciais.ler(),
      // #2923 — o RUN que mediu: o job no turno automático, o RASCUNHO na prévia
      // (é o que o `runId` da prévia já carrega). É o ponteiro que a resposta
      // aprovada usa para fechar a linha que a prévia deixou em aberto.
      runId: job?.id ?? preview?.runId ?? null,
      // Na prévia o rascunho AINDA NÃO saiu: a linha nasce "sem par" de propósito
      // (o cartão só conta o que chegou ao cliente), e quem a fecha é a resposta
      // aprovada. No turno automático o par nasce fechado, como sempre.
      rotuloAtual: preview ? null : 'enviado',
    },
    deps.jev ?? {},
  );
  let outOfTablePromiseAttempted = false;
  // Spec 15 (Wave 4 lê este flag): true quando open_human_case abriu um caso NESTE
  // turno — aqui só declara e seta; o consumo (ex.: guardrail de promessa) é da Wave 4.
  // (C01, -c01.15) O pedido de uma pessoa com a passagem desligada já abriu o caso.
  let openedCaseThisTurn = blocoDoPedidoDePessoa !== '' || passagemCombinada === 'caso_aberto';
  // Wave 4 — contador do fail-safe do guardrail anti-alucinação (case_promise_without_case):
  // 1º veto no turno é erro-de-ensino (o modelo re-tenta); persistir uma 2ª vez aciona o
  // auto-abre-caso (ver send_message.execute). Por turno (closure), nunca cross-turno.
  let casePromiseVetoCount = 0;
  // Contador do fail-safe do gate de vazamento de vocabulário interno
  // (`internal_vocabulary_leak`): 1º veto no turno ensina o modelo a reescrever; persistir
  // solta o envio com registro. Por turno (closure), nunca cross-turno.
  let internalVocabularyVetoCount = 0;
  // (C01, -c01.3) Os contadores das travas de conteúdo (`TRAVAS_DE_CONTEUDO_COM_FAIL_SAFE`),
  // um por código. Por turno (closure), nunca cross-turno.
  const vetosDeConteudo = new Map<string, number>();
  // (C01, -c01.15, revisão) O último envio vetado por uma trava de conteúdo antes do limite
  // (as de `TRAVAS_DE_CONTEUDO_COM_FAIL_SAFE`, a de vocabulário interno e, sem passagem, a
  // "consulte antes de enviar"). Sem passagem, se o turno acaba sem nova tentativa e nada
  // saiu, o fail-safe sem silêncio roda depois do laço com ele.
  let ultimoVetoDeConteudo = null as { trava: string; vetos: number; texto: string } | null;
  // Contador do fail-safe do gate de afirmação clínica (`clinical_claim`): 1º veto ensina;
  // persistir abre caso para a equipe — e o envio continua barrado. Por turno (closure).
  let clinicalClaimVetoCount = 0;
  // Uma recusa deste tipo devolve o texto confirmado ao modelo para que ele
  // reescreva antes de falar com o cliente. Não gasta envio nem toca no canal.
  let falseEmptyInboundVetoCount = 0;
  // A pausa humana (atraso-humano.ts) já foi paga NESTE turno? Por turno
  // (closure), como os contadores acima. O turno pode passar pela cadeia
  // `before_send` mais de uma vez — o modelo pode chamar `send_message` várias
  // vezes, e os fail-safes de promessa/vocabulário re-rodam a cadeia inteira.
  // Sem este flag, cada passagem cobraria do cliente uma espera nova, e um
  // turno com dois vetos ficaria mudo por mais de 20 segundos: o conserto do
  // "rápido demais" viraria o defeito simétrico, mais caro que o original.
  let jaEsperouComoHumano = false;
  // Knobs de atraso humano por conexão (0499) — lidos UMA vez por turno para a
  // pausa antes da 1ª bolha (`esperarComoHumano`) e para o jitter entre bolhas
  // (`throttle_ms + jitter_max_ms`). Sem linha em channel_knobs caem nos defaults
  // de defaults.ts — que espelham os valores históricos (regressão zero).
  const pacingDoTurno = !preview
    ? await loadChannelKnobs(pool, tenantId, input.channelSessionId, runLog)
    : null;
  const knobsDeAtrasoHumano = {
    atrasoNotarMs: pacingDoTurno?.knobs.atrasoNotarMs,
    msPorCaractere: pacingDoTurno?.knobs.msPorCaractere,
    atrasoMinimoMs: pacingDoTurno?.knobs.atrasoMinimoMs,
    atrasoMaximoMs: pacingDoTurno?.knobs.atrasoMaximoMs,
  };
  // Cap de envio (warm-up/diário) vetado neste turno — capturado aqui porque o veto
  // não empurra outcome nenhum a `outcomes` (ver comentário no ponto de captura, mais
  // abaixo). Diferente da janela horária (checada ANTES do modelo rodar, linha ~1233):
  // o cap depende de quanto já saiu HOJE, que muda com o turno concorrente — só dá pra
  // saber com certeza no momento do envio, não antes.
  let pacingCapVeto: { code: string; nextAllowedAt: Date } | null = null;
  // Lido por função: atribuído numa closure, comparar a variável direto estreita o tipo
  // para `null` e quebra o `if (pacingCapVeto !== null …)` do fim do turno.
  const capDeEnvioAtingido = (): boolean => pacingCapVeto !== null;
  // Best-effort: move o lead pra etapa `crm_stages.slug='chamar-humano'` do pipeline
  // dele (se o tenant tiver criado essa etapa — opt-in, ver `lib/leads/handoff-stage-move.ts`)
  // sempre que um caso humano abre neste turno, deliberado (open_human_case) ou pelo
  // fail-safe do `case_promise`. Sem isto, o funil no CRM não refletia o handoff que o
  // PRÓPRIO PROMPT do tenant promete ao lead ("vou verificar/encaminhar com o Fulano")
  // — medido num tenant de produção: caso aberto, funil parado em "Novo contato".
  // Nunca bloqueia nem derruba o turno — mesma disciplina de `triggerHandoff` (G1-G4),
  // que já chama o mesmo helper para o handoff por palavra-chave do cliente.
  const moverParaHandoffBestEffort = (reason: string): void => {
    moverLeadParaEtapaDeHandoff(createAdminClient(), {
      organizationId: tenantId,
      leadId,
      reason,
    }).catch((err) => {
      runLog.warn('moverLeadParaEtapaDeHandoff falhou (best-effort, caso humano)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };
  // Arma o `agendaStallGate` (before-send.ts): true assim que crm_find_free_slots,
  // crm_book_appointment ou crm_reschedule_appointment executar neste turno — marcado no
  // wrapper das tools MCP, mais abaixo. `send_message` lê o valor NO MOMENTO do envio; como
  // as tools do modelo rodam em passos anteriores do mesmo loop, o valor já está certo
  // quando o modelo decide mandar a resposta.
  let agendaToolCalledThisTurn = false;
  // Lido pelo `casePromiseGate` (#1873): true só depois de `schedule_followup` AGENDAR com
  // sucesso neste turno. Libera apenas a promessa de retorno do próprio assistente.
  let followupAgendadoNesteTurno = false;
  const outcomes: ChannelSendResult[] = [];
  // Citações acumuladas por buscas de conhecimento DESTE turno — anexadas à
  // próxima outbound enviada (shape de lib/ai/citations/types, que a UI já lê).
  let pendingCitations: ReturnType<typeof citationsFromHits> = [];
  let runError: Error | null = null;
  const noteRunError = (err: Error): void => {
    runError ??= err;
  };
  // (C01, -c01.15) O desfecho da frase dos fail-safes. Sem passagem, o veto da cadeia
  // (janela de 24 h fechada, bloqueio, LGPD, ritmo) não é erro do turno: a frase não
  // pode sair e não sai, e o caso aberto antes dela é o registro para a equipe (com o
  // erro, o job re-tentaria o turno inteiro, modelo incluso). Com passagem, o de sempre.
  const desfechoDoFailSafe = (espera: BeforeSendResult): DesfechoDaFraseDeEspera => {
    if (semPassagem && espera.status === 'vetoed') {
      runLog.warn('frase de verificação vetada pela cadeia — não sai; o caso aberto é o registro', {
        code: espera.code,
      });
      return 'pendente';
    }
    return desfechoDaFraseDeEspera(espera, { outcomes, noteRunError, log: runLog });
  };
  const avisoAoModeloDoFailSafe = semPassagem ? AVISO_AO_MODELO_SEM_PASSAGEM : AVISO_AO_MODELO_POR_DESFECHO;
  const avisoDeUltimaTentativa = semPassagem ? AVISO_DE_ULTIMA_TENTATIVA_SEM_PASSAGEM : AVISO_DE_ULTIMA_TENTATIVA;

  // Guideline-matching if-then (F3-09): o SINAL do turno (última mensagem inbound) decide
  // quais skills disparam. Corpos casados vão no SUFIXO da abertura (situacional, por-lead —
  // depois do prefixo cacheável); situação neutra ⇒ nenhum corpo (economia de tokens). Os
  // near-misses (probe sem hard-match) viram candidatos ao golden set, gravados como LINHA
  // em `golden_candidates` (sem texto de cliente, issue #1695) — só com a knob ligada.
  // Calculado AQUI, ANTES de
  // montar rawTools (Fase 2): o gate de read_skill_reference precisa do resultado do match
  // para decidir se a tool entra no turno (mesmo padrão de gate de search_knowledge/
  // request_human_handoff, feito antes do wrapToolsWithBreaker).
  // Sinal do matcher com o CONTEXTO recente (não só a última mensagem): a
  // conversa sobre motos continua e a skill não pode "cair" quando o cliente
  // responde a escolha ("A 2025"), senão as fotos da moto escolhida não saem.
  //
  // SÓ o matcher lê a janela. `skillSignal` segue sendo a ÚLTIMA inbound: ele
  // também alimenta o classificador de jailbreak e os candidatos de divergência
  // de estágio, e uma tentativa de jailbreak de cinco mensagens atrás não pode
  // seguir marcando todo turno seguinte.
  const skillSignal = latestInboundSignal(effectiveContext.messages);
  const sinalDoMatcher = recentInboundSignal(effectiveContext.messages);
  const skillMatch = matchSkills(skills, sinalDoMatcher);
  // Skills que o roteiro puxa neste passo entram JUNTO do match por palavra
  // (o nó `skill` diz "puxe isto aqui"). O match vence o empate por nome.
  const skillsDoRoteiro = (roteiro?.skills ?? [])
    .map((nome) => skills.find((sk) => sk.name === nome))
    .filter((sk): sk is (typeof skills)[number] => sk !== undefined)
    .filter((sk) => !skillMatch.matched.some((m) => m.name === sk.name));
  const matchedSkillsBlock = renderMatchedSkillBodies([...skillMatch.matched, ...skillsDoRoteiro]);
  if (!preview && deps.knobs.goldenCandidates === true) {
    await recordSkillMissCandidates(
      pool,
      {
        tenantId,
        leadId,
        jobId: liveJob().id,
        candidates: skillMatch.missCandidates,
      },
      runLog,
    );
  }
  // Fase 2: telemetria de ativação de skill (hard match + near-miss probe).
  if (!preview) {
    try {
      const rows: Array<[string, string | null, string]> = [
        ...skillMatch.matched.map(
          (s) => [s.name, s.versionId, 'hard'] as [string, string | null, string],
        ),
        ...skillMatch.missCandidates.map(
          (m) => [m.skill, null, 'probe'] as [string, string | null, string],
        ),
      ];
      if (rows.length > 0) {
        const values: string[] = [];
        const params: unknown[] = [];
        rows.forEach(([name, verId, trig], i) => {
          const b = i * 5;
          values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5})`);
          params.push(tenantId, name, verId, trig, liveJob().id);
        });
        await pool.query(
          `insert into skill_activations (organization_id, skill_name, skill_version_id, trigger, job_id) values ${values.join(',')}`,
          params,
        );
      }
    } catch (err) {
      runLog.warn('skill_activations não gravadas', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
      });
    }
  }

  /**
   * Os ids de catálogo que de fato ENTRARAM neste turno — não os que a tela
   * marcou. A diferença importa: quando a montagem falha, o turno segue sem elas,
   * e é o turno REAL que decide se a projeção arma. Ler a config aqui faria a
   * projeção ficar desligada num turno que, por acidente, não recebeu ferramenta
   * nenhuma — justo o turno em que ela é gratuita.
   *
   * Declarado ANTES de `rawTools` de propósito: o `execute` de `get_lead_context`
   * fecha sobre ele e o lê no momento da CHAMADA, quando as ferramentas de
   * catálogo já foram montadas (o `push` acontece bem abaixo, antes do loop do
   * modelo). Deixá-lo declarado depois funcionaria, mas esconderia a ordem de que
   * a correção depende.
   */
  const mcpToolIdsDoTurno: string[] = [];

  let propostaDeContinuacaoC01: PropostaContinuacaoC01 | undefined;
  const configDeContinuacaoC01 = configOrigemC01();
  // O schema não é autorização: prepararVideoNativo relê a política no envio.
  const videoNativoDisponivelNoTurno = politicaDeVideoDoTurno !== null && videoParaOTelefone(politicaDeVideoDoTurno, telefoneDoContato);
  const rawTools: ToolSet = {
    get_lead_context: tool({
      ...AGENT_TOOL_DEFS.get_lead_context,
      execute: async (): Promise<
        | LeadContextResult
        // A variante PROJETADA é um tipo próprio, não um `LeadContext` disfarçado
        // por cast: são payloads diferentes, e um `as` aqui faria o compilador
        // parar de vigiar exatamente a fronteira que este código existe para
        // manter. Note que `lgpd` não viaja nela — base legal e anonimização são
        // dado de conformidade que o runtime usa nos gates, e que o modelo nunca
        // precisou ler (no caminho não-projetado ele já ia junto; aqui para).
        | { ok: true; context: ContextoProjetado; tokenCount: number }
        | { ok: false; error: { code: string; message: string } }
      > => {
        try {
          const releitura = preview
            ? preview.context
            : await getLeadContext(
                pool,
                deps.crmCfg,
                {
                  tenantId,
                  leadId,
                  conversationId: input.conversationId,
                  fuso: fusoDaOrg,
                  camposDoCard: deps.knobs.ganchoAntesDoTurno !== undefined,
                },
                turnContextKnobs,
              );
          // Sem esta linha a projeção da abertura seria decorativa: bastaria o
          // modelo chamar esta ferramenta para receber o contexto CRU de volta,
          // com `lead_id`, `conversation_id` e caminho de mídia. A releitura é a
          // mesma superfície da abertura e tem de obedecer à mesma regra —
          // proteger só a porta da frente é não ter protegido.
          if (releitura.ok && turnoProjeta(mcpToolIdsDoTurno)) {
            return {
              ok: true,
              context: projetarContexto(releitura.context),
              tokenCount: releitura.tokenCount,
            };
          }
          return releitura;
        } catch (err) {
          // bug de programação: ensina o modelo a encerrar E derruba o job no fim
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao ler o contexto — encerre o turno agora.',
            },
          };
        }
      },
    }),
    send_template: tool({
      ...AGENT_TOOL_DEFS.send_template,
      execute: async ({ template_name, language, values }) => {
        tentativasDeEnvio += 1;
        // (C01) A trava do fail-safe vale para TODA ferramenta de envio: um template
        // depois da frase de espera chegaria ao cliente contrariando o encerramento
        // (o texto do template não passa pelo gate de vocabulário, de propósito).
        if (passadoAoHumano) return recusaPorPassagemAoHumano();
        // (C01, rodada 6) Teto cheio sem pendência por retomar: recusa de cara, como sempre.
        if (tetoCheio() && porRetomar.size === 0) return recusaPorTeto();
        // O texto RENDERIZADO vai como `body` da cadeia: os gates de promessa,
        // spinning e disclosure avaliam exatamente o que o contato vai ler. Sem
        // isso, "usar template" seria a forma de escapar dos guardrails de conteúdo.
        // A definição DESTA conexão (lib/channels/linha-do-espelho.ts): sem o
        // escopo, com canal oficial e parceiro espelhando o mesmo nome, o agente
        // renderizava e passava pelos gates o texto de OUTRO número.
        const linha =
          (await definicaoNaConexao<{
            components: unknown;
            parameter_format: string;
            status: string;
          }>(pool, ['components', 'parameter_format', 'status'], {
            organizationId: tenantId,
            name: template_name,
            language,
            channelSessionId: input.channelSessionId,
          })) ?? undefined;
        if (linha === undefined) {
          return {
            ok: false,
            error: {
              code: 'template_desconhecido',
              message:
                `não existe template "${template_name}" em ${language} nesta conta. ` +
                'Encerre o turno; um humano precisa configurá-lo.',
            },
          };
        }
        // "Existe" não é "pode ser disparado". A regra vive em template-binding.ts e
        // o caminho HUMANO já a respeitava (recusa `not_approved` no menu do composer);
        // este caminho não a consultava — e é o que age SEM humano olhando. Um template
        // PENDING ou REJECTED iria à Graph API, voltaria erro genérico, e o modelo
        // trataria como falha de infraestrutura em vez de configuração pendente.
        //
        // Erro SEPARADO de `template_desconhecido` de propósito: as duas causas pedem
        // ações humanas diferentes — criar o template, ou esperar/consertar a análise
        // da Meta. Colapsá-las manda o operador procurar no lugar errado.
        if (!isStatusSendable(linha.status)) {
          return {
            ok: false,
            error: {
              code: 'template_nao_aprovado',
              message:
                `o template "${template_name}" existe mas está ${linha.status} na Meta — ` +
                'só um template APPROVED pode ser disparado. Encerre o turno; ' +
                'um humano precisa resolver a aprovação.',
            },
          };
        }

        const rendered = renderTemplateBody(linha.components, values, {
          name: template_name,
          language,
          parameterFormat: linha.parameter_format,
        });
        // (C01, rodada 6) Teto cheio: só a retomada de um template já registrado neste
        // job passa (mesmo nome, idioma e valores — a identidade do ledger). Template
        // novo é intenção nova: recusa.
        if (
          tetoCheio() &&
          !(await conhecido({ body: rendered, template: { name: template_name, language, values } }))
        ) {
          return recusaPorTeto();
        }

        // (C01) `cadeiaDeEnvio`, não `runBeforeSend`: a passagem ao humano é reconferida
        // no ponto comum, sob a serialização (achado 3 da segunda revisão adversarial).
        const chain = await cadeiaDeEnvio(() =>
          runBeforeSend({
            pool,
            log: runLog,
            agentOperation,
            tenantId,
            leadId,
            jobId: liveJob().id,
            channelSessionId: input.channelSessionId,
            body: rendered,
            // Só ESTE gate muda; stop, LGPD e pacing continuam valendo integralmente.
            isTemplate: true,
            optedOutThisTurn,
            // Resposta do turno, mesmo sendo template: lê a janela de resposta (0495).
            resposta: eTurnoDeResposta(liveJob()),
            crmDailyLimit: null,
            now: clock(),
            sleep: deps.sleep,
            lgpd,
            send: (finalBody: string) => {
              pararDigitando(); // a mensagem sai agora; renovar depois dela mentiria
              return enviarPeloCanal({
                tenantId,
                leadId,
                jobId: liveJob().id,
                jobClaim: claimOfJob(liveJob()),
                agentOperation,
                conversationId: input.conversationId,
                body: finalBody,
                template: { name: template_name, language, values },
                // (C01) A identidade sem a emenda da cadeia (ver `identidadeDoEnvio`). O
                // template não passa pelos ajustes de estilo: a cadeia começa do renderizado.
                ...identidadeDoEnvio(finalBody, finalBody, rendered),
              });
            },
          }),
        );

        if (chain.status === 'vetoed') {
          return { ok: false, error: { code: chain.code, message: chain.message } };
        }
        const outcome = chain.outcome;
        outcomes.push(outcome);
        if (outcome.kind === 'sent' || outcome.kind === 'already_sent') {
          return {
            ok: true,
            status: 'enviada',
            message_id: outcome.messageId,
            // Explícito: sem isso o modelo tende a emendar texto livre depois do
            // template — que a janela fechada recusaria.
            message: 'template enviado. Não escreva mais nada neste turno.',
          };
        }
        return { ok: true, status: 'aceita_aguardando_canal' };
      },
    }),
    search_knowledge: tool({
      ...AGENT_TOOL_DEFS.search_knowledge,
      execute: async ({ query }) => {
        const fontes = agentConfig?.knowledgeSourceIds ?? [];
        if (fontes.length === 0 && agentConfig?.activeKbVersionId == null) {
          return {
            ok: false,
            error: {
              code: 'no_knowledge_base',
              message: 'este agente não tem material de consulta habilitado — siga sem ele.',
            },
          };
        }
        const out = await searchKnowledge(
          pool,
          {
            organizationId: tenantId,
            knowledgeSourceIds: fontes,
            kbVersionId: agentConfig?.activeKbVersionId ?? null,
            query,
            topK: agentConfig?.ragTopK ?? 5,
            threshold: agentConfig?.ragSimilarityThreshold ?? 0.4,
            jobId: job?.id,
            agentId: agentConfig?.agentId ?? null,
          },
          { log: runLog, embed: deps.embed },
        );
        if (out.ok && out.results.length > 0) {
          evidenciasComerciais.registrarConhecimento(out);
          // As citações são montadas AQUI, pelo código, a partir do resultado
          // cru — é por isso que os ids podem sair do que vai ao modelo sem
          // perder nada: quem precisa deles é esta linha, não o modelo.
          pendingCitations = citationsFromHits(out.results);
        }
        // (C01, -c01.3, rodada 2) As URLs que a base RAG devolveu valem como as da base
        // externa (`FERRAMENTA_DA_BASE`): entram em `urlsDaBase`, e a trava "link
        // permitido" deixa passar o link exato que o modelo acabou de ler. Antes só a
        // consulta externa alimentava o conjunto, e o link legítimo do material era
        // vetado (achado 5 da 1ª revisão adversarial da -c01.3).
        if (out.ok) for (const url of urlsNoResultado(out.results)) urlsDaBase.add(url);
        if (out.ok) registrarConsulta(out.results);
        // `chunk_id` e `knowledge_source_id` viajavam CRUS para o modelo em toda
        // busca com RAG — dois UUIDs por resultado, sem uso nenhum do lado dele
        // (nenhuma ferramenta os aceita como argumento). UUID cru na resposta ao
        // cliente foi MEDIDO nesta base; esta era uma fonte silenciosa dele.
        return turnoProjeta(mcpToolIdsDoTurno) ? projetarRetornoDeTool(out) : out;
      },
    }),
    send_message: tool({
      ...AGENT_TOOL_DEFS.send_message,
      execute: async ({ body: corpoDoModelo, produto_codigo, video_chave }, opcoes) => {
        // (C01, -c01.8; integração V1) Qualquer tentativa nova substitui a pendente,
        // inclusive vídeo inválido: o fim do turno não pode soltar a resposta antiga.
        envioVetadoPorEstilo = null;
        tentativasDeEnvio += 1;
        // O texto sai no formato do WhatsApp — sem `\n` literal nem
        // `**negrito**` de Markdown na tela do cliente. Antes de qualquer gate,
        // para que o corpo vazio, as bolhas e a pausa humana meçam o que sai.
        // Ver `formato-whatsapp.ts`.
        const body = formatarParaWhatsApp(corpoDoModelo);
        // V1: uma única mensagem de vídeo e legenda. Nenhuma degradação para
        // texto, nenhum lote de fotos/vídeo e nenhuma cópia no preview.
        if (video_chave !== undefined && !videoNativoDisponivelNoTurno) {
          return { ok: false, error: { code: 'video_desligado', message:
            'Vídeo nativo não está disponível neste turno; nada foi enviado. ' + ORIENTACAO_TEXTO_SEM_MIDIA } };
        }
        // (C01, -c01.12) O texto não é mais a legenda: sai em bolhas em volta do vídeo, sem o teto de 1024.
        if (video_chave !== undefined && (produto_codigo !== undefined || preview)) {
          return { ok: false, error: { code: 'video_configuracao_invalida', message:
            'Vídeo nativo não combina com produto_codigo. A prévia não executa vídeo; não considere o anexo enviado. ' + ORIENTACAO_TEXTO_SEM_MIDIA } };
        }
        // (C01, -c01.14) As tabelas cobradas cujo resultado NÃO estava no que o modelo leu
        // ao escrever ESTA mensagem. (`opcoes.messages` abre o passo, sem o passo desta
        // chamada: a consulta pedida junto com o envio não conta.)
        const consultasFaltando = tabelasCobradas.filter((tabela) => !leuConsultaDaTabela(opcoes?.messages, tabela));
        // CORPO VAZIO NÃO SAI. Medido ao vivo (2026-09-19): o `gpt-4o-mini`
        // chamou `send_message` várias vezes com corpo que virou vazio e o
        // WhatsApp do cliente recebeu bolhas em branco. O schema garante
        // min(1) no argumento, mas um `\n`/espaço passa e vira vazio depois do
        // trim/gates. Recusar aqui devolve ao modelo para reescrever — nunca
        // manda bolha em branco.
        if (body.trim() === '') {
          return {
            ok: false,
            error: {
              code: 'corpo_vazio',
              message:
                'O texto da mensagem ficou vazio. Escreva a resposta de verdade e chame send_message de novo.',
            },
          };
        }
        // DUPLICATA PRÓXIMA NO MESMO TURNO (near-dup): o corpo é quase idêntico a algo
        // que JÁ foi aceito e enviado NESTE turno, ou que está EM VOO agora (tool calls
        // paralelas do mesmo passo — a reserva vira logo abaixo, antes do primeiro
        // await; a candidata checada ainda não foi reservada, então nunca se suprime
        // a si mesma). O contrato é UMA resposta adequada e completa — repetição
        // imediata é redundância, não informação nova (mudança de valor/negação é
        // exceção na régua: preço, hora ou "não" trocado passam, ver near-dup.ts).
        // Suprime sem tocar no canal nem no ledger (nada é marcado como entregue),
        // devolvendo ao modelo um erro de ENSINO (mesma forma de corpo_vazio/
        // resposta_obsoleta). Cobre o caminho de recuperação do turno mudo: a
        // correção re-entra por aqui, na janela em memória. Bolhas de UM
        // send_message não se comparam entre si (só candidato contra candidato),
        // então fatiamento legítimo não se autossuprime.
        const corpoRepetido = dupTrava.checar(body);
        if (corpoRepetido !== null) {
          runLog.info('duplicate_suppressed — candidato quase idêntico ao já aceito no turno', {
            job_id: job?.id ?? null,
            prior_len: corpoRepetido.length,
            candidato_len: body.length,
          });
          // RASTRO PARA O OPERADOR (#2996, item 7): suprimir sem registrar é
          // silêncio invisível na timeline — quem opera precisa ver que o agente
          // DECIDIU não falar e por quê. Mesmo vocabulário do veto de guardrail
          // (`send_vetoed`), motivo legível pela `vetoReason` (sem código cru na
          // tela), metadados SÓ ids e tamanhos — nunca o conteúdo da mensagem
          // (PII: a linha aparece na tela e no export LGPD). Sem lastro (a
          // supressão acontece ANTES da cadeia, não existe trace) a linha entra
          // como 'system' com `actor_agent_id` — regra da própria 0071. Try/catch:
          // a timeline não pode derrubar a recusa que ela descreve.
          try {
            const roteou = await emitAgentActivityForContact({
              pool,
              organizationId: tenantId,
              contactId: leadId,
              type: 'send_vetoed',
              sourceModule: 'near-dup',
              sourceId: job?.id ?? null,
              ...(agentConfig?.agentId ? { agentId: agentConfig.agentId } : {}),
              reason: vetoReason('near_dup', 'duplicate_suppressed'),
              payload: {
                gate: 'near_dup',
                code: 'duplicate_suppressed',
                conversation_id: input.conversationId,
                prior_len: corpoRepetido.length,
                candidato_len: body.length,
              },
            });
            if (!roteou.routed) {
              runLog.warn('supressão near-dup não roteada na timeline do negócio', {
                reason: roteou.reason,
              });
            }
          } catch (err) {
            runLog.warn('atividade da supressão near-dup não gravada', {
              error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
            });
          }
          return {
            ok: false,
            error: {
              code: 'duplicate_suppressed',
              message:
                'Você já enviou uma mensagem muito parecida a esta nesta conversa, depois da última fala do cliente — ela NÃO foi reenviada. ' +
                'Não repita a mesma informação. Se há algo genuinamente novo a acrescentar, envie SÓ a parte nova; ' +
                'senão encerre o turno agora.',
            },
          };
        }
        if (claimsCurrentInboundIsEmpty(body, mensagemDoJob)) {
          falseEmptyInboundVetoCount += 1;
          if (falseEmptyInboundVetoCount < MAX_VETOS_DE_FALSO_VAZIO) {
            return {
              ok: false,
              error: {
                code: 'false_empty_inbound',
                message:
                  'O cliente enviou texto nesta mensagem. Não diga que ela veio vazia, em branco ou sem texto. ' +
                  `Responda ao pedido real agora: ${JSON.stringify(mensagemDoJob)}. ` +
                  `Esta é a tentativa de correção ${falseEmptyInboundVetoCount}.`,
              },
            };
          }
          // Não há segunda cadeia a re-rodar aqui (diferente do vocabulário
          // interno, que desarma um gate e chama `runBeforeSend` de novo): esta
          // barreira é local ao `execute`, então soltar é seguir para o resto do
          // caminho de envio, com a cadeia inteira ainda pela frente.
          runLog.warn('fail-safe do gate de falso-vazio: envio liberado após vetos seguidos', {
            vetos: falseEmptyInboundVetoCount,
          });
        }
        if (passadoAoHumano) return recusaPorPassagemAoHumano();
        // (C01, rodada 6) Teto cheio sem pendência por retomar: recusa de cara, como
        // sempre. Com pendência, segue até o plano do envio (depois das fotos), que
        // decide pelo ledger o que é retomada e o que é novo. O erro fica escrito aqui
        // (é o de `recusaPorTeto`): os testes do autor leem o código dele neste corpo.
        if (tetoCheio() && porRetomar.size === 0) {
          return {
            ok: false,
            error: {
              code: 'max_sends_per_turn',
              message:
                `você já enviou ${seq} mensagens neste turno (teto: ${maxSendsPerTurn}). ` +
                'NÃO envie mais nada agora — encerre o turno e espere a resposta do lead.',
            },
          };
        }
        // RESERVA EM VOO (#2996, item 6): do gate até aqui o CAMINHO DE PASSAGEM
        // é tudo síncrono (nenhuma operação assíncrona entre `checar` e
        // `reservar`; o único ponto que cede o event loop mora no ramo de
        // supressão, que termina em return), então check-then-reserve é atômico
        // no event loop — a próxima chamada paralela do passo só roda depois
        // desta tick e vê a reserva. Daqui até o `finally` da cadeia esta
        // candidata vale como "em envio": três send_message quase idênticos num
        // mesmo passo não passam todos pela checagem. Veto/falha/exceção removem
        // a reserva (os `liberar` explícitos + o `finally`); envio aceito
        // PROMOVE para a memória durável (exatamente uma vez, em `promover`).
        // JANELA PRÉ-CADEIA COM DONO (revisão do #2996, item 6): as consultas de
        // antes da cadeia — a de resposta obsoleta, a de preparo de fotos e (C01) o
        // plano da retomada — não têm catch próprio; uma exceção delas escaparia por
        // CIMA do `finally` da cadeia e deixaria a reserva órfã em `emVoo`,
        // suprimindo depois a re-tentativa legítima da candidata que nunca saiu
        // (no provedor com chave de reserva da assinatura, o turno até re-entra
        // no modelo e esbarra nela). Este bloco envolve a reserva e as consultas:
        // em exceção ele SOLTA a reserva e RE-LANÇA o erro original
        // intacto — sem traduzir para `internal_error`, sem mudar classificação
        // nem desfecho do turno; só o vazamento deixa de existir. Os `liberar`
        // dos returns estruturados seguem valendo (return não passa por catch).
        // `let` das fotos (e da retomada) declarado antes do bloco porque o escopo
        // precisa alcançar a cadeia; envolver a reserva não altera o caminho do gate —
        // ele segue inteiramente síncrono do `checar` até a reserva.
        let fotosDoProduto: FotoParaEnvio[] = [];
        let videoNativo: VideoParaEnvio | null = null;
        let imagemDaPagina: ImagemPreparada | null = null;
        let fotosQueFaltaram = 0;
        // (C01) Ligado pelo fail-safe de vocabulário interno antes de mandar a frase de
        // espera: é o ÚNICO envio que passa pela reconferência de `enviarPeloCanal`
        // depois da passagem ao humano.
        let enviandoFraseDeEspera = false;
        // (C01, rodada 6) O texto entregue à cadeia neste envio — o do modelo, ou a frase
        // de espera do fail-safe (o mesmo valor do `body:` dela, abaixo): é dele que a
        // identidade no ledger parte (`identidadeDoEnvio`).
        const corpoDaCadeia = (): string =>
          enviandoFraseDeEspera ? fraseDoFailSafe : body;
        // (C01, rodada 7) O `send` da frase de espera é `enviarFraseDeEspera`, no escopo
        // do turno (rodada 8): só a frase, nunca o plano da retomada deste envio.
        let retomada: Awaited<ReturnType<typeof planejarRetomada>> | null = null;
        try {
          dupTrava.reservar(body);
          // RESPOSTA OBSOLETA: o cliente escreveu de novo enquanto este turno pensava.
          // Só antes do PRIMEIRO envio — cortar a meio uma resposta já começada é pior
          // que a duplicata. A mensagem nova tem job próprio, que lê a conversa inteira
          // e responde a tudo de uma vez. Ver `respostaFicouObsoleta`.
          // (C01, -c01.3, rodada 3) "Antes do primeiro envio" é antes da primeira resposta
          // que CHEGOU ao lead (`leadTemResposta`), não `seq` zerado: `seq` conta também o
          // envio que o canal devolveu `failed` ou `unavailable`, e depois dele nenhuma
          // resposta começou — a seguinte saía desatualizada. O mesmo erro do aviso da
          // passagem (achado 1 da 2ª revisão adversarial da -c01.3).
          if (
            !preview &&
            !leadTemResposta &&
            (await respostaFicouObsoleta(
              pool,
              { organizationId: tenantId, conversationId: input.conversationId, jobId: liveJob().id },
              deps.knobs.respostaObsoletaTetoMs ?? 0,
            ))
          ) {
            runLog.info('resposta descartada — o cliente escreveu de novo durante o turno', {
              job_id: liveJob().id,
              conversation_id: input.conversationId,
            });
            // #1943: marca o turno como descartado. NADA mais sai dele, nem a
            // pergunta pendente do roteiro — ela segue feita para o turno da
            // mensagem nova. Ver `perguntaDoRoteiroPodeSair` no `enviar`.
            turnoDescartado = true;
            // Nada saiu: a reserva em voo não pode virar memória (nem sobreviver
            // ao turno como entrada órfã). #2996, item 6.
            dupTrava.liberar(body);
            return {
              ok: false,
              error: {
                code: 'resposta_obsoleta',
                message:
                  'O cliente mandou mensagem nova enquanto você escrevia; esta resposta ficou desatualizada e NÃO foi enviada. ' +
                  'NÃO chame send_message de novo neste turno — encerre agora. O próximo turno lê a conversa inteira e responde a tudo de uma vez.',
              },
            };
          }
          // A foto do produto (ideia de @vgamkt, #1130): preparada ANTES da cadeia e
          // fora do lock do número — a cópia no Storage é rede. Código errado volta
          // ao modelo sem enviar nada; foto que não copiou sai do envio e o texto
          // segue (degradar para só texto). Ver `agent/fotos-do-produto.ts`.
          if (video_chave !== undefined) {
            const preparado = await prepararVideoNativo(pool, deps.copiarVideo ?? copiarVideoNoStorage(), {
              tenantId, conversationId: input.conversationId, chave: video_chave, telefone: telefoneDoContato,
            });
            if (!preparado.ok) {
              dupTrava.liberar(body);
              return { ok: false, error: { code: preparado.code, message: preparado.message + ' ' + ORIENTACAO_TEXTO_SEM_MIDIA } };
            }
            videoNativo = preparado.media;
          }
          if (produto_codigo !== undefined && produto_codigo.trim() !== '' && !preview) {
            const preparadas = await prepararFotosDoProduto(pool, deps.copiarFoto ?? copiarFotoNoStorage(runLog), {
              tenantId,
              conversationId: input.conversationId,
              codigo: produto_codigo,
            });
            if (!preparadas.ok) {
              // Nada saiu: libera a reserva antes de devolver o erro ao modelo.
              dupTrava.liberar(body);
              return { ok: false, error: { code: preparadas.code, message: preparadas.message } };
            }
            fotosDoProduto = preparadas.fotos;
            fotosQueFaltaram = preparadas.tinha - preparadas.fotos.length;
          }
          // (C01, rodada 6) Teto cheio com pendência por retomar: o plano das mensagens
          // físicas deste envio, separadas entre as que o ledger já conhece e as novas.
          // Nenhuma conhecida = intenção nova: recusa por teto, como sempre. Alguma
          // conhecida: a cadeia roda e o `send` manda SÓ elas (ver `enviarSoAsConhecidas`).
          // (C01) Imagem da página: só no texto puro com link da consulta desta resposta.
          // Qualquer dúvida ou falha de arquivo = só o texto, com o motivo no log.
          if (imagensDaOrg.enabled && !preview && !videoNativo && fotosDoProduto.length === 0) {
            const ids = { tenantId, conversationId: input.conversationId };
            imagemDaPagina = await prepararImagemDaResposta({
              politica: imagensDaOrg, paginas: paginasDaResposta, corpo: body, telefone: telefoneDoContato,
              lerEnfaseDoCard, ids,
              jaRecebeu: (key) => jaRecebeuNaConversa(pool, ids, key),
              jaNoJob: (media) => conhecido({ body: '', media }),
              copiar: deps.copiarImagem ?? copiarImagemNoStorage(),
              log: (msg, extra) => runLog.info(msg, extra),
            });
          }
          retomada = tetoCheio() ? await planejarRetomada(body, fotosDoProduto, videoNativo, imagemDaPagina?.imagem.media) : null;
          if (retomada !== null && retomada.conhecidas.length === 0) {
            dupTrava.liberar(body);
            return recusaPorTeto();
          }
          // F4-04: sinaliza (independente do gate F4-01/F4-08) se ESTA candidata é uma
          // promessa fora de tabela — usado só para correlacionar com o jailbreak no fim do
          // turno. A detecção é determinística (decidePromise); sem tabela do tenant = no-op.
          if (
            promiseTable !== null &&
            !decidePromise({ candidate: body, table: promiseTable }).allow
          ) {
            outOfTablePromiseAttempted = true;
          }
        } catch (err) {
          // EXCEÇÃO PRÉ-CADEIA (revisão do #2996, item 6): nada saiu — a reserva
          // órfã sai junto e o erro sobe idêntico ao de antes (nenhum code novo,
          // nenhum return inventado). `liberar` é idempotente: se um caminho já
          // tiver liberado, aqui é no-op.
          dupTrava.liberar(body);
          throw err;
        }
        // Cadeia de guardrails (F2-13): stop/opt-out → anti-ban → spinning rodam
        // AQUI, entre a decisão do modelo e o adapter. Se um gate veta, o
        // channel.send NÃO acontece e a razão volta ao modelo como erro instrutivo;
        // seq só avança quando o envio é de fato tentado (gate veto não gasta seq
        // — preserva o alinhamento (job_id, seq) do ledger F2-06 entre re-runs).
        try {
          // Wave 4 (spec 15 §10.2): estado de caso lido FRESCO a cada tentativa de envio
          // (pode ter mudado dentro deste MESMO turno via open_human_case, chamado antes
          // deste send_message). casesEnabled false (tela não habilita) → sempre false,
          // sem query — o casePromiseGate já é no-op nesse caso de qualquer forma.
          const hasOpenCase =
            agentConfig?.casesEnabled === true
              ? await hasOpenCaseForContact(pool, tenantId, input.conversationId)
              : false;
          // Args reusados EXATAMENTE (mesmo objeto) no re-run do fail-safe abaixo — só
          // hasOpenCase/openedCaseThisTurn mudam depois do auto-abre-caso.
          const beforeSendArgs = {
            pool,
            log: runLog,
            agentOperation,
            tenantId,
            leadId,
            jobId: liveJob().id,
            channelSessionId: input.channelSessionId,
            body,
            optedOutThisTurn,
            // `inbound_turn`/`case_reply_turn` respondem a quem escreveu e leem a
            // janela de RESPOSTA (0495). `followup_turn` retoma conversa parada e
            // continua na janela de DISPARO.
            resposta: eTurnoDeResposta(liveJob()),
            // ponytail: channel_sessions.daily_message_limit do CRM ainda não é lido
            // no runtime — null cai nos degraus de warm-up (conservadores). Injetar
            // aqui quando o drain expuser o limite da sessão.
            crmDailyLimit: null,
            now: clock(),
            sleep: deps.sleep,
            lgpd,
            casesEnabled: agentConfig?.casesEnabled ?? false,
            hasOpenCase,
            openedCaseThisTurn,
            // Nome(s) próprio(s) que o prompt do tenant usa pra retaguarda humana (ex.:
            // "Fulano") — o mesmo vocabulário que `matchesHandoffKeyword` já usa do lado
            // do CLIENTE, agora somado ao alvo genérico do `casePromiseGate` do lado do
            // que o MODELO promete. Ver `GateContext.humanPromiseExtraTargets`.
            // (C01, -c01.34) Com o retorno da equipe ativo, "vou te passar para a <pessoa>" sem o caso
            // também é promessa: o nome da pessoa combinada entra no alvo.
            humanPromiseExtraTargets: agentConfig?.handoffKeywords?.concat(nomeDaPassagemCombinada) ?? nomeDaPassagemCombinada,
            // A rede contra vazamento de vocabulário interno arma AQUI e só aqui: este é
            // o único corpo escrito pelo MODELO, e o único caminho em que o veto vira
            // erro instrutivo que ele pode consertar no turno seguinte. O `send_template`
            // (mais acima) fica desarmado de propósito — o texto lá é do humano e já
            // aprovado pela Meta; vetá-lo devolveria ao modelo a culpa por uma frase que
            // não é dele, e a única saída seria o silêncio. O follow-up determinístico
            // idem (ver GateContext.internalVocabularyEnforced).
            enforceInternalVocabulary: true,
            // (C01) As URLs que a base devolveu neste turno passam pelo gate acima.
            urlsDaBase,
            // (C01, -c01.3) As travas novas ligadas na organização (só aqui: texto do
            // modelo), lidas a cada execução da cadeia. A frase de espera do fail-safe
            // abaixo herda estes args, mas é texto do sistema: sai sem elas.
            travasDeEnvio: (): TravasArmadas => (enviandoFraseDeEspera ? {} : travasArmadas({ consultasFaltando })),
            // Afirmação clínica: mesma razão do vocabulário (só o corpo do MODELO), e
            // só para a organização que ligou a camada — ver
            // `GateContext.clinicalClaimEnforced`. Sem linha, desligada: não há padrão de
            // ambiente para uma proteção que só faz sentido em saúde.
            enforceClinicalClaim: camadaLigada(camadas.afirmacao_clinica, false),
            // Mesmo padrão do vocabulário interno: só o `send_message` arma — é o único
            // corpo escrito pelo modelo. `active` é ter QUALQUER ferramenta de agenda:
            // um agente que só CONSULTA promete "vou verificar" igual, e enquanto a
            // condição era só `crm_book_appointment` ele ficava sem o gate. Quem não tem
            // ferramenta de agenda nenhuma segue desarmado — vetá-lo não teria cura.
            agenda: {
              active: agentConfig !== null && temFerramentaDeAgenda(agentConfig.toolIds),
              ferramentas: agentConfig === null ? [] : ferramentasDeAgendaDoAgente(agentConfig.toolIds),
              toolCalledThisTurn: agendaToolCalledThisTurn,
            },
            followup: {
              disponivel: rawTools.schedule_followup !== undefined,
              agendadoNesteTurno: followupAgendadoNesteTurno,
            },
            ...(deps.knobs.disclosureMode !== undefined
              ? { disclosureMode: deps.knobs.disclosureMode }
              : {}),
            // Gate 5 (F4-02): classificador semântico roteado pelo MESMO seam agnóstico (budget
            // da org checado nele). Closure com tenant/lead/job da ROW fechados — nunca do payload.
            ...(semanticClassifier !== undefined
              ? { classifyPromiseSemantic: semanticClassifier }
              : {}),
            // Conferência de fato (#2231): só o `send_message` arma, pelo mesmo
            // motivo do vocabulário interno — é o único corpo escrito pelo
            // modelo. Um `null` devolvido (não conferido) é fail-open.
            conferirAfirmacoes,
            // Pausa humana do turno, paga FORA do lock do número (issue #654). Antes ela
            // era paga dentro do `send` logo abaixo (via `antesDaPrimeira`), e o `send`
            // só acontece com o `pg_advisory_xact_lock` do canal na mão — cada turno
            // segurava a fila do NÚMERO por 1,2s–7,5s além do necessário. Agora o
            // guardrail a paga antes de tomar conexão: sem transação aberta durante a espera.
            //
            // O texto que dimensiona a pausa é a 1ª bolha do MESMO fatiamento que o
            // `sendInBubbles` usa (`splitForSend` é a fonte única da decisão) — a pausa
            // segue proporcional ao que o cliente lê primeiro, não ao corpo todo.
            //
            // Diferença declarada: aqui o texto é o `body` PRÉ-cadeia; o `finalBody`
            // pós-disclosure só existe do lado de dentro do guardrail. Um disclosure
            // prependado pelo gate F4-05 não entra na conta da espera (antes entrava,
            // porque o gancho recebia `finalBody`).
            esperaForaDoLock: async (): Promise<void> => {
              // Uma vez por TURNO — o flag impede que um re-run do fail-safe (veto de
              // promessa/vocabulário) cobre a espera de novo do mesmo cliente.
              if (jaEsperouComoHumano) return;
              jaEsperouComoHumano = true;
              // A 1ª bolha vai sair: a renovação para aqui. Depois da mensagem, um
              // "digitando…" novo leria como uma segunda resposta a caminho.
              pararDigitando();
              // `liveChannel()`, não `channel`: o transporte é anulável (preview não tem
              // canal) e este é o MESMO acessor que o `send` logo abaixo usa. Resolver
              // antes da espera mantém o desfecho de preview idêntico ao de antes —
              // `preview_transport_forbidden` na hora, e não depois da pausa.
              const canal = liveChannel();
              const ms = await esperarComoHumano({
                texto:
                  splitForSend(
                    body,
                    agentConfig?.splitMessages ?? false,
                    agentConfig?.splitMaxChars ?? 600,
                    Math.max(1, maxSendsPerTurn - seq),
                  )[0] ?? body,
                // Os quatro números do atraso por conexão (0499). Vazios (sem
                // linha em channel_knobs / preview) = defaults históricos.
                knobs: knobsDeAtrasoHumano,
                // `processamentoMs` é a contribuição do #849 (@Teowfb): a pausa humana desconta o
                // tempo que o turno JÁ gastou pensando, em vez de somar em cima dele. Sem este
                // argumento o `gasto` de `atraso-humano.ts` cai no `?? 0` e o desconto não acontece —
                // o cliente espera duas vezes. O ponto de chamada mudou de lugar com a #654 (a pausa
                // saiu de `antesDaPrimeira`, dentro do lock, para cá), e o desconto veio junto.
                processamentoMs: performance.now() - inicioDoProcessamento,
                sleep: deps.sleep ?? ((s) => new Promise((resolve) => setTimeout(resolve, s))),
                log: runLog,
                ...(canal.signalTyping
                  ? {
                      sinalizarDigitando: (): Promise<void> =>
                        canal.signalTyping!({ tenantId, conversationId: input.conversationId }),
                    }
                  : {}),
              });
              runLog.info('atraso humano antes da 1ª bolha', { atraso_ms: ms, fora_do_lock: true });
            },
            // `finalBody` = corpo após a cadeia (o disclosureGate F4-05 pode prependar o
            // disclosure via inject); é ELE que vai ao canal, não o `body` capturado da tool.
            send: async (finalBody: string, dbUnderLock: Queryable) => {
              // T5: leitura sob o lock de before-send. Só o literal repetido sai;
              // o resto passou pelas mesmas travas. Replay e mídia mantêm o caminho original.
              if (!preview && leadId && !videoNativo && fotosDoProduto.length === 0 && retomada === null) {
                const matricula = await prepararMatriculaUmaVez(dbUnderLock, {
                  organizationId: tenantId, contactId: leadId,
                  conversationId: input.conversationId, jobId: liveJob().id,
                }, politicaMatricula, finalBody, paginasMatricula);
                if (matricula.reason !== 'none') {
                  runLog.info('T5: fechamento repetido suprimido; resposta útil preservada', { motivo: matricula.reason });
                  finalBody = matricula.body;
                  if (!finalBody) {
                    const prior = reciboDaMatriculaSuprimida(matricula);
                    registrarRespostaAoLead(prior.kind);
                    return prior;
                  }
                }
              }
              pararDigitando(); // a mensagem sai agora; renovar depois dela mentiria
              corposEnviados.push(finalBody);
              const sleep =
                deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
              const jitter = () =>
                // Piso no throttle anti-ban do número (1.2s default) — bolhas são
                // mensagens físicas. Lê os knobs da CONEXÃO (throttle_ms + jitter_max_ms,
                // 0499) e não o literal: desde a 0010 os dois já são configuração por
                // número, e o call site estava cravando `1200 + rand*800` ignorando-a.
                (pacingDoTurno?.knobs.throttleMs ?? 1200) +
                Math.floor(Math.random() * (pacingDoTurno?.knobs.jitterMaxMs ?? 800));
              const enviar = (
                corpo: string,
                media?: FotoParaEnvio | VideoParaEnvio,
              ): Promise<ChannelSendResult> =>
                enviarPeloCanal(
                  {
                    tenantId,
                    leadId,
                    jobId: liveJob().id,
                    jobClaim: claimOfJob(liveJob()),
                    agentOperation,
                    conversationId: input.conversationId,
                    body: corpo,
                    ...(media ? { media } : {}),
                    ...identidadeDoEnvio(corpo, finalBody, comoACadeiaComeca(corpoDaCadeia())),
                    ...(media && 'type' in media && media.type === 'video' ? { identidade: IDENTIDADE_DA_LEGENDA_DO_VIDEO } : {}),
                    ...retratoDoEnvio(imagemDaPagina, media),
                  },
                  { fraseDeEspera: enviandoFraseDeEspera },
                );
              if (retomada !== null) return enviarSoAsConhecidas(retomada.conhecidas, {
                // (C01, -c01.12) o vídeo do plano já vem sem legenda: vai direto, como a foto
                enviar: (corpo, media) => enviar(corpo, media),
                sleep, jitter,
              });
              // V1: só depois de TODOS os guardas, pelo mesmo canal e ledger.
              // A legenda final (inclusive apresentação) precisa caber inteira.
              // (C01, -c01.12) "digitando…" entre as bolhas, com a pausa de sempre (o jitter anti-ban). Isto roda
              // com a trava do número presa: uma espera maior aqui seguraria a fila do WhatsApp inteiro (#654).
              const entreBolhas = async (_proxima: string): Promise<void> => {
                try {
                  const canal = liveChannel();
                  await canal.signalTyping?.({ tenantId, conversationId: input.conversationId });
                } catch { /* sem "digitando" (preview, canal fora): a pausa continua */ }
                await sleep(jitter());
              };
              if (videoNativo) {
                // (C01, -c01.12) O texto em bolhas e o vídeo sem legenda antes da última (Lauro, 28/10). O teto do
                // turno vale só para as novas, como em `sendInBubbles`; o vídeo novo ocupa uma vaga.
                const video = videoNativo;
                const naturais = splitForSend(finalBody, agentConfig?.splitMessages ?? false, agentConfig?.splitMaxChars ?? 600);
                const bolhasNaturais = naturais.length === 0 ? [finalBody] : naturais;
                const registradas = await Promise.all(bolhasNaturais.map((b) =>
                  conhecido({ body: b, ...identidadeDoEnvio(b, finalBody, comoACadeiaComeca(corpoDaCadeia())) })));
                const videoConhecido = await conhecido({ body: '', media: video, identidade: IDENTIDADE_DA_LEGENDA_DO_VIDEO });
                const bolhas = aplicarTetoAsNovas(bolhasNaturais, registradas, Math.max(1, maxSendsPerTurn - seq - (videoConhecido ? 0 : 1)));
                return enviarComVideo(bolhas, {
                  enviarTexto: (b) => enviar(b),
                  enviarVideo: () => enviar('', video),
                  pausa: (proxima) => proxima === null ? sleep(jitter()) : entreBolhas(proxima),
                });
              }
              // Cada foto é uma mensagem física: só vão as que cabem no que resta do teto
              // do turno (a checagem de `max_sends_per_turn` acima roda uma vez, antes).
              // O resto é medido ANTES DE CADA FOTO, depois do texto: o texto acima do
              // teto de legenda sai à parte e também gasta o teto.
              // (C01) A imagem da página antes do texto, contando no teto, só se o link
              // da consulta continua no texto que a cadeia liberou.
              // (C01, -c01.12) Com `antes_do_link`, a arte sai dentro das bolhas (`antesDaBolha`, abaixo).
              const arteNoLink = arteAntesDoLink(imagemDaPagina, finalBody) ? imagemDaPagina : null;
              let arteSaiu = false;
              const parou = arteNoLink ? null : await enviarImagemDaPagina(imagemDaPagina, finalBody, {
                restantes: () => maxSendsPerTurn - seq,
                bolhasDoTexto: Math.max(1, splitForSend(finalBody, agentConfig?.splitMessages ?? false, agentConfig?.splitMaxChars ?? 600).length),
                conhecido: (media) => conhecido({ body: '', media }),
                enviar,
                sleep,
                jitter,
                registrar: (desfecho, extra) => runLog.info(`imagem da página: ${desfecho}`, { key: imagemDaPagina?.imagem.key, version: imagemDaPagina?.imagem.version, ...extra }),
              });
              if (parou) return parou;
              return enviarComFotos(finalBody, fotosDoProduto, {
                sleep,
                jitter,
                restantes: () => maxSendsPerTurn - seq,
                ...(preview ? {} : { jaRegistrada: (foto, legenda) => conhecido({ body: legenda, media: foto }) }),
                enviarFoto: (foto, legenda) => enviar(legenda, foto),
                enviarTexto: (texto) =>
                  sendInBubbles(texto, {
                    enabled: agentConfig?.splitMessages ?? false,
                    maxChars: agentConfig?.splitMaxChars ?? 600,
                    // O teto do turno vale para as bolhas: o que passa dele vai junto na última.
                    // (C01, -c01.12) A arte no meio das bolhas guarda a vaga dela.
                    maxBubbles: Math.max(1, maxSendsPerTurn - seq - (arteNoLink ? 1 : 0)),
                    // (C01) … mas só para as bolhas NOVAS. Na re-execução do job, a
                    // posição recuperada já conta as bolhas que o canal aceitou; sem
                    // perguntar ao ledger quais são, o mesmo texto era refatiado com
                    // teto menor e saía junto numa bolha nova — A e B de novo no
                    // aparelho do cliente (achado 1 da segunda revisão adversarial).
                    ...(preview
                      ? {}
                      : {
                          // A mesma identidade com que a bolha vai ao ledger (`identidadeDoEnvio`).
                          jaRegistrada: (bolha: string) =>
                            conhecido({ body: bolha, ...identidadeDoEnvio(bolha, finalBody, comoACadeiaComeca(corpoDaCadeia())) }),
                        }),
                    sleep,
                    jitter,
                    // A pausa humana do turno NÃO mora mais aqui: ela subiu para
                    // `esperaForaDoLock` (paga antes de o guardrail tomar o lock do número) —
                    // issue #654. Neste ponto fica só o jitter anti-ban entre bolhas.
                    send: (bubble) => enviar(bubble),
                    entreBolhas,
                    ...(arteNoLink
                      ? {
                          antesDaBolha: async (bolha: string) => {
                            if (arteSaiu || !citaAlgumLink(bolha, arteNoLink.links)) return null;
                            arteSaiu = true;
                            const { imagem } = arteNoLink;
                            return enviarImagemAntes(imagem, {
                              restantes: () => maxSendsPerTurn - seq,
                              bolhasDoTexto: 1,
                              jaRegistrada: () => conhecido({ body: '', media: imagem.media }),
                              enviarImagem: () => enviar('', imagem.media),
                              sleep,
                              jitter,
                              registrar: (desfecho, extra) => runLog.info(`imagem da página (antes do link): ${desfecho}`, { key: imagem.key, version: imagem.version, ...extra }),
                            });
                          },
                        }
                      : {}),
                    // (C01, -c01.15) A emenda do teto nunca é silenciosa.
                    aoEmendar: (conta) =>
                      runLog.warn('bolhas além do teto do turno emendadas na última', {
                        ...conta,
                        trava_texto_longo_armada: travasDaOrg.travas.textoLongo && !estiloDesarmado('texto_longo'),
                      }),
                  }),
              });
            },
          };
          let chain = await cadeiaDeEnvio(() => runBeforeSend(beforeSendArgs));
          if (chain.status === 'vetoed' && chain.code === 'case_promise_without_case') {
            // Wave 4 — fail-safe da invariante sagrada: o lead NUNCA recebe promessa-de-
            // humano sem caso aberto. 1ª vez no turno: erro-de-ensino (o modelo re-tenta —
            // abre o caso OU reformula sem prometer humano). Persistiu (2ª vez): o SISTEMA
            // abre um caso mínimo e libera o envio — nunca deixa a promessa passar sem caso.
            casePromiseVetoCount += 1;
            if (casePromiseVetoCount < 2) {
              return { ok: false, error: { code: chain.code, message: chain.message } };
            }
            const auto = await openCase(
              pool,
              {
                tenantId,
                conversationId: input.conversationId,
                agentId: agentConfig?.agentId ?? null,
              },
              {
                title: 'Atendimento que precisa de um humano',
                summary: body, // a mensagem-promessa que a IA tentou enviar
                blocker:
                  'Aberto automaticamente: a IA prometeu envolver um humano e não abriu o caso (fail-safe do guardrail).',
                source: 'guardrail_autofallback',
                contextSnapshot: buildCaseContextSnapshot(),
              },
            );
            if (!auto.ok) {
              // openCase falhou (ex.: já existe outro caso aberto por corrida) — NÃO envie
              // prometendo humano sem caso; mantém a invariante com o erro de ensino original.
              return { ok: false, error: { code: chain.code, message: chain.message } };
            }
            openedCaseThisTurn = true;
            moverParaHandoffBestEffort('case_promise_autofallback');
            // Re-roda a cadeia INTEIRA agora que há caso aberto — o send real acontece
            // DENTRO do runBeforeSend (via args.send); nunca chamamos o canal por fora
            // (perderia pacing/lgpd/stop). ponytail: re-roda a cadeia inteira no fail-safe
            // (raro) — pode reaplicar 1 espera de pacing; aceitável pelo caminho ser
            // excepcional.
            chain = await cadeiaDeEnvio(() =>
              runBeforeSend({
                ...beforeSendArgs,
                hasOpenCase: true,
                openedCaseThisTurn: true,
              }),
            );
          }
          // (Autor, 1.86) A afirmação clínica vem antes das nossas travas de estilo, como na
          // cadeia (`clinical_claim` roda antes de `agenda_stall` e das travas da C01).
          if (chain.status === 'vetoed' && chain.code === 'clinical_claim') {
            // Fail-safe do gate de afirmação clínica. Ao contrário do vocabulário interno,
            // este NUNCA solta o envio: não existe "frase com diagnóstico, mas melhor que
            // silêncio". O que muda na insistência é que o sistema chama a equipe — abre um
            // caso com a frase barrada — e o erro devolvido ao modelo passa a dizer que a
            // equipe foi acionada, para ele avisar a pessoa sem repetir a afirmação. A
            // resposta seguinte passa pelo `case_promise` porque o caso agora existe.
            clinicalClaimVetoCount += 1;
            if (
              clinicalClaimVetoCount >= MAX_VETOS_DE_AFIRMACAO_CLINICA &&
              agentConfig?.casesEnabled === true &&
              !openedCaseThisTurn &&
              !hasOpenCase
            ) {
              const auto = await openCase(
                pool,
                {
                  tenantId,
                  conversationId: input.conversationId,
                  agentId: agentConfig?.agentId ?? null,
                },
                {
                  title: 'Pergunta clínica que precisa de um profissional',
                  summary: body, // a mensagem que o assistente tentou enviar e foi barrada
                  blocker:
                    'Aberto automaticamente: o assistente insistiu numa afirmação clínica ' +
                    '(diagnóstico, remédio, promessa de resultado ou câncer) e o envio foi barrado.',
                  source: 'guardrail_autofallback',
                  contextSnapshot: buildCaseContextSnapshot(),
                },
              );
              if (auto.ok) {
                openedCaseThisTurn = true;
                moverParaHandoffBestEffort('clinical_claim_autofallback');
                return {
                  ok: false,
                  error: {
                    code: chain.code,
                    message:
                      'A mensagem continua barrada. A equipe já foi acionada: diga à pessoa, ' +
                      'em uma frase, que um profissional da equipe vai falar com ela, sem ' +
                      'repetir nada sobre diagnóstico, remédio ou resultado.',
                  },
                };
              }
            }
            return { ok: false, error: { code: chain.code, message: chain.message } };
          }
          // (C01, -c01.3, item 2) As travas de ESTILO (`TRAVAS_DE_ESTILO`): 1º veto ensina;
          // no 2º a trava se desarma no turno e a cadeia roda de novo — a mensagem sai como
          // sairia sem ela. Depois do caso, para valer também no re-run do fail-safe dele.
          while (chain.status === 'vetoed' && Object.hasOwn(TRAVAS_DE_ESTILO, chain.code)) {
            // (C01, -c01.15) Sem passagem, a "consulte antes de enviar" é de conteúdo: segue
            // para o contador e o fail-safe das travas de conteúdo, abaixo.
            if (estiloViraConteudo(chain.code, semPassagem)) break;
            const vetos = (vetosDeEstilo.get(chain.code) ?? 0) + 1;
            vetosDeEstilo.set(chain.code, vetos);
            if (vetos < MAX_VETOS_DE_ESTILO) {
              envioVetadoPorEstilo = {
                trava: chain.code,
                entrada: {
                  body,
                  ...(produto_codigo !== undefined ? { produto_codigo } : {}),
                  ...(video_chave !== undefined ? { video_chave } : {}),
                },
              };
              return { ok: false, error: { code: chain.code, message: chain.message } };
            }
            runLog.info('trava de estilo no limite: desarmada no turno, a mensagem sai sem ela', {
              trava: chain.code,
              vetos,
            });
            // `travasArmadas()` já não arma esta trava; o caso aberto pelo fail-safe
            // acima segue valendo no re-run.
            chain = await cadeiaDeEnvio(() =>
              runBeforeSend({
                ...beforeSendArgs,
                ...(openedCaseThisTurn ? { hasOpenCase: true, openedCaseThisTurn: true } : {}),
              }),
            );
          }
          if (chain.status === 'vetoed' && chain.code === 'internal_vocabulary_leak') {
            // Fail-safe do gate de vazamento — O CLIENTE NUNCA FICA SEM RESPOSTA, E O
            // TEXTO VETADO NUNCA CHEGA A ELE.
            //
            // (C01) A versão anterior desarmava o gate no 2º veto e soltava o texto "com
            // registro": o vocabulário interno chegava ao cliente, só que medido. A
            // medição é produto deste gate; a liberação não era. Agora os dois lados
            // valem ao mesmo tempo: 1º veto ensina; 2º ensina e avisa que é a última
            // tentativa; 3º: o texto vetado não sai, o cliente recebe uma frase curta de
            // espera, um caso é aberto para uma pessoa da equipe (é ela quem responde),
            // o lead vai à etapa de passagem e a passagem fica gravada
            // (`performHumanHandoff`, depois da frase). A frase passa pela cadeia
            // inteira (pacing, LGPD, stop) — nunca chamamos o canal por fora.
            internalVocabularyVetoCount += 1;
            if (internalVocabularyVetoCount < MAX_VETOS_DE_VOCABULARIO_INTERNO) {
              ultimoVetoDeConteudo = { trava: chain.code, vetos: internalVocabularyVetoCount, texto: body };
              const ultima = internalVocabularyVetoCount === MAX_VETOS_DE_VOCABULARIO_INTERNO - 1;
              return {
                ok: false,
                error: {
                  code: chain.code,
                  message: ultima ? `${chain.message} ${avisoDeUltimaTentativa}` : chain.message,
                },
              };
            }
            runLog.warn(
              'fail-safe do gate de vocabulário interno: texto vetado não sai — caso aberto e frase de espera enviada',
              { vetos: internalVocabularyVetoCount },
            );
            const caso = await abrirCasoDoFailSafe(
              pool,
              {
                tenantId,
                conversationId: input.conversationId,
                agentId: agentConfig?.agentId ?? null,
              },
              {
                title: 'Resposta travada pela revisão automática',
                // O texto que o modelo tentou mandar: é o que a pessoa precisa ver para
                // responder no lugar dele.
                summary: body,
                // (C01) O caso é aberto ANTES da frase de espera (sem pessoa acionada a frase
                // não sai), então este texto não pode afirmar que o cliente a recebeu: o
                // desfecho vem depois (`desfechoDaFraseDeEspera`) e pode ser pendente.
                blocker: semPassagem
                  ? fimDoBloqueioSemPassagem(
                      `a IA tentou ${internalVocabularyVetoCount} vezes responder com vocabulário interno do ` +
                        'sistema e a mensagem não saiu',
                    )
                  : `Aberto automaticamente: a IA tentou ${internalVocabularyVetoCount} vezes responder com ` +
                    'vocabulário interno do sistema e a mensagem não saiu. O sistema manda uma frase de espera ' +
                    'ao cliente (a entrega aparece na conversa); uma pessoa precisa responder.',
                source: 'guardrail_autofallback',
                contextSnapshot: buildCaseContextSnapshot(),
              },
              runLog,
            );
            if (!caso.ok && caso.error.code !== 'case_already_open') {
              // Sem pessoa acionada não há frase de espera honesta: o erro sobe e o job
              // re-tenta pela fila (o cliente não fica mudo — fica atrasado, com rastro).
              const falha = new Error(`fail-safe de vocabulário interno sem caso: ${caso.error.code}`);
              noteRunError(falha);
              return {
                ok: false,
                error: {
                  code: 'internal_error',
                  message: 'não foi possível acionar a equipe — encerre o turno agora.',
                },
              };
            }
            openedCaseThisTurn = true;
            moverParaHandoffBestEffort('vocabulario_interno_autofallback');
            passadoAoHumano = true;
            // (C01, -c01.15, revisão) Sem passagem, com mensagem deste turno já no lead, só o
            // caso: a frase de verificação depois da resposta seria outra mensagem fora de hora.
            if (semPassagem && (leadTemResposta || corposEnviados.length > 0)) {
              runLog.info('fail-safe de vocabulário interno sem passagem: o lead já tem mensagem deste turno — só o caso', {
                vetos: internalVocabularyVetoCount,
              });
              return {
                ok: false,
                error: {
                  code: 'internal_vocabulary_leak_handoff',
                  message:
                    `Sua mensagem NÃO foi enviada: depois de ${internalVocabularyVetoCount} tentativas ela ainda levava ` +
                    `vocabulário interno do sistema. ${AVISO_AO_MODELO_SEM_FRASE_SEM_PASSAGEM} ` +
                    'NÃO escreva mais nada neste turno — encerre agora.',
                },
              };
            }
            // A frase de espera é texto de código, não do modelo: a cadeia inteira vale
            // (inclusive este gate), menos o spinning — frase fixa repetida entre leads
            // não é blast, é a mesma razão do aviso de escalação (`enforceSpinning`).
            // (C01) A frase é texto de código, não a apresentação do produto: sai sem as
            // fotos que a mensagem vetada pedia (a mensagem vetada não sai mais) e por um
            // `send` só dela — o plano da retomada do teto cheio é do corpo do modelo.
            fotosDoProduto = [];
            enviandoFraseDeEspera = true;
            const espera = await runBeforeSend({
              ...beforeSendArgs,
              body: fraseDoFailSafe,
              hasOpenCase: true,
              openedCaseThisTurn: true,
              enforceSpinning: false,
              // (C01, rodada 7) Só a frase sai: nunca o `send` do modelo (ver `enviarFraseDeEspera`).
              send: enviarFraseDeEspera,
            });
            // (C01) Desfecho por desfecho: só `sent`/`already_sent` é cliente avisado;
            // `unavailable` registra o erro (achado 3 da revisão adversarial). Ver
            // `desfechoDaFraseDeEspera`.
            const desfecho = desfechoDoFailSafe(espera);
            // (C01) A PASSAGEM FICA GRAVADA (achado 2 da quarta revisão adversarial). Até
            // aqui o fail-safe abria o caso, movia a etapa em best-effort e ligava
            // `passadoAoHumano` — só na closure. `openCase` não grava `force_human` nem
            // `bot_silenced_until`, que é o que `isLeadInHandoff` lê no início de cada
            // turno; a etapa de passagem é opt-in do tenant. Num pipeline sem ela, a
            // próxima mensagem do cliente (ou o retry deste job) voltava ao modelo, que
            // respondia normal — depois de o cliente ler "Uma pessoa continua a conversa
            // com você por aqui". Agora o mecanismo canônico: `force_human`, silêncio
            // durável, crons cancelados e o aviso na Central, com o desfecho da frase
            // ("essa pessoa sabe que estou vindo?").
            //
            // DEPOIS da frase, não antes: `force_human` arma o `stopGate` que a vetaria
            // (a ordem do autor nos outros gatilhos). O caso não duplica o aviso —
            // `openCase` escreve só `agent_cases`/`agent_case_events`. Sem `passagem`
            // (a linha de `passagens_de_atendimento`): as listas de origem e de motivo
            // são fechadas no código e no banco (CHECK da migration 0291), e nenhuma
            // descreve este caminho sem mentir na tela (`caso_escalado` é "Uma pessoa da
            // equipe escalou um atendimento"); valor novo é migration, fora desta
            // branch. O caso `guardrail_autofallback` é o registro: carrega o texto
            // vetado, que é o que a pessoa precisa ler.
            //
            // Idempotente (re-executar é no-op semântico), mas at-least-once com escritas
            // separadas e `force_human` primeiro: uma falha no meio deixa a passagem
            // incompleta, e o retry do job NÃO a refaz (`isLeadInHandoff` pula o turno).
            // Por isso uma nova tentativa imediata aqui; falhando de novo, o erro não
            // some (`noteRunError`) e o caso aberto acima é o registro. Ver
            // `gravarPassagemComNovaTentativa` (achado 2 da quinta revisão adversarial).
            // (C01, -c01.15) Sem passagem, nada é gravado: o caso aberto acima é o registro,
            // e o próximo turno é da IA de novo.
            if (!semPassagem) await gravarPassagemComNovaTentativa(
              () =>
                performHumanHandoff(
                  pool,
                  { tenantId, leadId, conversationId: input.conversationId },
                  {
                    reason: MOTIVO_DA_PASSAGEM_POR_VOCABULARIO_INTERNO,
                    conversationSummary: buildHandoffSummary(previous),
                    inboxTitle: TITULO_DA_PASSAGEM_POR_VOCABULARIO_INTERNO,
                    avisoAoLead: avisoAoLeadPelaFraseDeEspera(espera),
                    log: runLog,
                  },
                ),
              { log: runLog, noteRunError },
            );
            return {
              ok: false,
              error: {
                code: 'internal_vocabulary_leak_handoff',
                message:
                  `Sua mensagem NÃO foi enviada: depois de ${internalVocabularyVetoCount} tentativas ela ainda levava ` +
                  `vocabulário interno do sistema. ${avisoAoModeloDoFailSafe[desfecho]} ` +
                  'NÃO escreva mais nada neste turno — encerre agora.',
              },
            };
          }
          if (
            chain.status === 'vetoed' &&
            (Object.hasOwn(TRAVAS_DE_CONTEUDO_COM_FAIL_SAFE, chain.code) ||
              estiloViraConteudo(chain.code, semPassagem))
          ) {
            // (C01, -c01.3, item 1d) As travas de conteúdo com contador e fail-safe, pela
            // régua da de vocabulário interno (acima): 1º veto ensina; 2º ensina e avisa
            // que é a última tentativa; 3º: o texto vetado não sai e o turno passa à
            // equipe pelo caminho comum (`passarAoHumanoSemResposta`: caso com o texto
            // vetado, frase de espera pelo `send` exclusivo, passagem gravada). Um
            // contador por trava, por turno.
            const vetos = (vetosDeConteudo.get(chain.code) ?? 0) + 1;
            vetosDeConteudo.set(chain.code, vetos);
            if (vetos < MAX_VETOS_DE_CONTEUDO) {
              ultimoVetoDeConteudo = { trava: chain.code, vetos, texto: body };
              const ultima = vetos === MAX_VETOS_DE_CONTEUDO - 1;
              return {
                ok: false,
                error: {
                  code: chain.code,
                  message: ultima ? `${chain.message} ${avisoDeUltimaTentativa}` : chain.message,
                },
              };
            }
            let desfecho: DesfechoDaFraseDeEspera | 'sem_frase';
            try {
              desfecho = await passarAoHumanoSemResposta({
                motivo: 'veto_de_conteudo',
                trava: chain.code,
                vetos,
                texto: body,
              });
            } catch (err) {
              // Sem pessoa acionada não há frase de espera honesta: o erro sobe pelo
              // `runError` e o job re-tenta (o cliente fica atrasado, com rastro).
              noteRunError(err instanceof Error ? err : new Error(String(err)));
              return {
                ok: false,
                error: {
                  code: 'internal_error',
                  message: 'não foi possível acionar a equipe — encerre o turno agora.',
                },
              };
            }
            return {
              ok: false,
              error: {
                code: `${chain.code}_handoff`,
                message:
                  `Sua mensagem NÃO foi enviada: depois de ${vetos} tentativas a revisão automática ainda a ` +
                  `travava. ${desfecho === 'sem_frase' ? AVISO_AO_MODELO_SEM_FRASE_SEM_PASSAGEM : avisoAoModeloDoFailSafe[desfecho]} ` +
                  'NÃO escreva mais nada neste turno — encerre agora.',
              },
            };
          }
          if (chain.status === 'vetoed') {
            // Cap de warm-up/diário: reescrever o texto não resolve (é rate limit, não
            // conteúdo) — ensinar o modelo a "tentar de novo" só gasta passo. Guardamos
            // pra reagendar o JOB inteiro depois que o turno terminar (mesmo padrão de
            // `rescheduleJob` já usado pra janela horária), em vez de deixar o lead sem
            // resposta até a próxima mensagem dele chegar (ou nunca).
            if (
              (chain.code === 'warmup_cap' || chain.code === 'daily_cap') &&
              chain.nextAllowedAt !== undefined
            ) {
              pacingCapVeto = { code: chain.code, nextAllowedAt: chain.nextAllowedAt };
            }
            // Erro de ENSINO pt-br (mesmo shape de get_lead_context/breaker): o
            // modelo o vê no turno seguinte. NÃO é exceção — não derruba o run.
            return { ok: false, error: { code: chain.code, message: chain.message } };
          }
          const outcome = chain.outcome;
          outcomes.push(outcome);
          // MEMÓRIA DE DUPLICATA: só o que saiu de fato vira referência para a régua.
          // sent/already_sent/queued = o corpo (ou quase) chegou/chegará ao cliente;
          // blocked/failed/unavailable não é resposta — não deve suprimir a próxima.
          // `promover` = transição exatamente uma vez: sai de `emVoo` e entra em
          // `aceitos` (o `finally` depois disso é no-op nesta candidata).
          if (outcome.kind === 'sent' || outcome.kind === 'already_sent' || outcome.kind === 'queued') {
            dupTrava.promover(body);
          }
          if (outcome.kind === 'sent' && pendingCitations.length > 0) {
            try {
              await pool.query(
                `update messages
                 set metadata = coalesce(metadata, '{}'::jsonb)
                   || jsonb_build_object('citations', $3::jsonb, 'ai_generated', true)
                 where organization_id = $1 and id = $2`,
                [tenantId, outcome.messageId, JSON.stringify(pendingCitations)],
              );
            } catch (err) {
              // citação é enriquecimento, não invariante — falha só loga.
              runLog.warn('citações não anexadas à outbound', {
                message_id: outcome.messageId,
                error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
              });
            }
            pendingCitations = [];
          }
          switch (outcome.kind) {
            case 'sent':
            case 'already_sent': {
              const avisos = [
                ...(fotosQueFaltaram > 0
                  ? [
                      `${fotosQueFaltaram} foto(s) do produto não puderam ser enviadas; o texto foi. Não diga ao cliente que mandou essas fotos.`,
                    ]
                  : []),
                // (C01, rodada 6) O que ficou de fora na retomada com o teto cheio.
                ...(retomada !== null && retomada.novas > 0 ? [avisoDaRetomada(retomada.novas)] : []),
              ];
              return {
                ok: true,
                status: 'enviada',
                message_id: outcome.messageId,
                ...(produto_codigo !== undefined
                  ? {
                      // Na retomada, só as fotos que o ledger conhecia saíram.
                      fotos_enviadas:
                        retomada !== null
                          ? retomada.conhecidas.filter((m) => m.media !== undefined).length
                          : fotosDoProduto.length,
                    }
                  : {}),
                ...(avisos.length > 0 ? { aviso: avisos.join(' ') } : {}),
              };
            }
            case 'queued':
              return {
                ok: true,
                status: 'aceita_aguardando_canal',
                message:
                  'o canal aceitou a mensagem e vai enviá-la quando a sessão voltar — não reenvie.',
                ...(retomada !== null && retomada.novas > 0 ? { aviso: avisoDaRetomada(retomada.novas) } : {}),
              };
            case 'blocked':
              return {
                ok: false,
                error: {
                  code: 'contato_bloqueado',
                  message:
                    'o contato optou por não receber mensagens (bloqueio irrevogável) — não envie mais nada e encerre o turno.',
                },
              };
            case 'failed':
              return {
                ok: false,
                error: {
                  code: 'envio_falhou',
                  message:
                    'o canal falhou ao enviar — não tente de novo neste turno; o sistema fará retry.',
                },
              };
            case 'unavailable':
              // transiente (transporte/tool do canal): ensina o modelo a parar; o
              // job re-tenta com a MESMA idempotency_key (ledger ficou 'requested').
              noteRunError(
                new Error(
                  `canal indisponível no envio (${outcome.reason}) — job re-tentado pela fila`,
                ),
              );
              return {
                ok: false,
                error: {
                  code: 'envio_indisponivel',
                  message:
                    'não consegui enviar agora (canal indisponível) — encerre o turno; o sistema re-tentará.',
                },
              };
          }
        } catch (err) {
          // bug de programação no adapter: ensina o modelo a encerrar E derruba o job.
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno no envio — encerre o turno agora.',
            },
          };
        } finally {
          // LIBERAÇÃO (#2996, item 6): toda tentativa que reservou termina aqui.
          // Sucesso já promoveu (saiu de `emVoo` dentro de `promover` — este
          // `liberar` é no-op); veto, blocked/failed/unavailable, exception e
          // timeout saem de `emVoo` sem virar memória. Nenhuma reserva sobrevive
          // à tentativa, então nada fica preso "em voo" suprimindo re-tentativas
          // legítimas.
          dupTrava.liberar(body);
        }
      },
    }),
    update_lead_state: tool({
      ...AGENT_TOOL_DEFS.update_lead_state,
      execute: async (raw) => {
        try {
          const update = await applyLeadStateUpdate(
            pool,
            { tenantId, leadId, jobId: liveJob().id },
            raw,
          );
          if (!update.ok) {
            return update; // erro de ensino (payload fora da whitelist / transição inválida)
          }
          if (update.transition !== null) {
            // Espelho no CRM. Falha NUNCA reverte o harness (fonte da verdade do
            // funil) nem falha o job: humano resolve via inbox_items. Os motivos
            // de MIRROR_WARN_ONLY (tenant sem mapa; humano moveu o card antes) são
            // só warn — estado legítimo do produto não é incidente. Os outros dois
            // merecem aviso PRÓPRIO, cada um no seu: `fora_do_escopo` (nada quebrou,
            // o dono decide se libera o funil) e `perda_sem_motivo` (#917 — o card
            // não anda porque a perda exige um motivo que só o humano pode dar).
            const mirror = await mirrorLeadStageToCrm(pool, deps.crmCfg, {
              tenantId,
              leadId,
              toStage: update.transition.to,
              ...(agentConfig !== null ? { pipelineIds: agentConfig.pipelineIds } : {}),
              ...(update.transition.reason !== undefined
                ? { reason: update.transition.reason }
                : {}),
            });
            if (!mirror.ok) {
              runLog.warn('espelho de stage no CRM falhou — harness mantido', {
                to_stage: update.transition.to,
                reason: mirror.reason,
              });
              // QUAL aviso cada recusa produz, e como ele deixa de se repetir, é
              // decisão de `move-lead-stage` — aqui só se passa o motivo e o
              // lead. Ver `abreAvisoDoEspelhoRecusado`: escrever o
              // `insertInboxItem` à mão neste ponto é o que deixava o `dedupe`
              // sem guarda.
              await abreAvisoDoEspelhoRecusado(pool, tenantId, {
                leadId,
                motivo: mirror.reason,
                detalhe: mirror.detail,
                etapaDeDestino: update.transition.to,
              });
            }
          }
          // F3-11: o estágio que o modelo confirmou (a máquina F2-10 gravou) — base da
          // comparação com a sugestão do classificador no fechamento do run.
          confirmedStage = update.state.stage;
          return {
            ok: true,
            status: 'estado_atualizado',
            stage: update.state.stage,
            message: update.message,
          };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao atualizar o estado do lead — encerre o turno agora.',
            },
          };
        }
      },
    }),
    // F3-05: memória durável por lead. save_lead_note é MUTANTE (fora de
    // READ_ONLY_TOOLS); tenant/lead vêm da ROW do job (closure), nunca do payload.
    // Hard cap do índice imposto AQUI na escrita (applySaveLeadNote) — estouro vira
    // ensino pedindo consolidação, sem gravar (padrão Hermes).
    save_lead_note: tool({
      ...AGENT_TOOL_DEFS.save_lead_note,
      execute: async (raw) => {
        try {
          const res = await applySaveLeadNote(
            pool,
            { tenantId, leadId },
            { budgetTokens: deps.knobs.notesIndexMaxTokens },
            raw,
          );
          if (!res.ok) {
            return res; // ensino (payload fora da whitelist / orçamento do índice estourado)
          }
          return {
            ok: true,
            status: 'nota_salva',
            superseded: res.superseded,
            message: res.message,
          };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao salvar a nota — encerre o turno agora.',
            },
          };
        }
      },
    }),
    // get_lead_note é READ-ONLY: relê o corpo de UMA nota do lead pelo id (sob demanda —
    // o índice só traz headline). Escopado por (tenant, lead) do closure.
    get_lead_note: tool({
      ...AGENT_TOOL_DEFS.get_lead_note,
      execute: async ({ note_id }) => {
        try {
          const noteId = note_id.trim();
          const body = noteId === '' ? null : await getLeadNoteBody(pool, tenantId, leadId, noteId);
          if (body === null) {
            return {
              ok: false,
              error: {
                code: 'note_not_found',
                message:
                  'não há nota com esse id na memória deste lead — confira o id no índice de memória.',
              },
            };
          }
          return { ok: true, note_id: noteId, body };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao ler a nota — encerre o turno agora.',
            },
          };
        }
      },
    }),
    // F4-06: handoff humano acionado pelo PRÓPRIO modelo (cidadão de 1ª classe). MUTANTE
    // (seta force_human no CRM + cancela crons + inbox), fora de READ_ONLY_TOOLS. tenant/
    // lead/conversation vêm da ROW do job (closure), nunca do payload do modelo.
    request_human_handoff: tool({
      ...AGENT_TOOL_DEFS.request_human_handoff,
      execute: async (raw) => {
        passouParaAEquipe = true;
        // A conversa vai para a equipe: o robô não fala mais neste turno. O aviso
        // do piso logo abaixo sai pelo canal SEM passar pelos `send` que param a
        // renovação — sem esta linha o "digitando…" reacendia DEPOIS do "vou te
        // passar para a equipe", até o `finally`.
        pararDigitando();
        try {
          // ═══ O PISO: se o modelo não falou, o sistema fala ═══
          //
          // A descrição da tool manda avisar o lead ANTES de chamá-la, e a
          // mensagem de retorno repete. Mas capacidade que depende de o modelo
          // LEMBRAR é capacidade que não existe metade das vezes — a mesma
          // conclusão que fez `expectativaDeAtendimento` parar de esperar que
          // ele consultasse a disponibilidade sozinho.
          //
          // Sem resposta ao lead neste job significa: o modelo decidiu passar a
          // conversa sem dizer nada a ninguém — e depois desta tool ele não consegue
          // mais falar, porque `force_human` arma o `stopGate`. Então o aviso
          // determinístico sai AGORA, antes do handoff.
          //
          // Com resposta, ele JÁ falou; mandar o aviso ali em cima seria o robô
          // dizendo duas vezes a mesma coisa, com palavras diferentes. Confiamos na
          // fala dele e registramos o desfecho dela.
          //
          // (C01, -c01.3, rodada 3) "Já falou" é `leadTemResposta` (com o desfecho em
          // `respostaAoLead`), não `seq`: `seq` é o contador do TETO e conta também o
          // envio que o canal devolveu `failed` ou `unavailable`. Depois de um envio que
          // não chegou, a passagem pulava o aviso e gravava `avisado: true` — o lead
          // mudo e a equipe lendo que ele "JÁ foi avisado" (achado 1 da 2ª revisão
          // adversarial da -c01.3). E o desfecho gravado é o real: a resposta só na fila
          // do CRM não é lead avisado (`avisoPelaRespostaDoTurno`). O aviso que sai
          // passa pelo canal que registra a evidência: aceito, o lead tem resposta, e o
          // fail-safe da última tentativa não manda a frase de espera em dobro.
          const aviso =
            !leadTemResposta || respostaAoLead === null
              ? await avisarLeadDaEscalacao(pool, avisoDaEscalacao().ids, {
                  ...avisoDaEscalacao().base,
                  channel: canalQueRegistraAResposta(),
                  motivo: 'pediu_humano',
                })
              : avisoPelaRespostaDoTurno(respostaAoLead);
          // O contexto do TURNO vai junto, e sai da closure: `previous` é o
          // checkpoint durável e `inboundsPendentes` é o que o cliente disse e
          // ainda não foi respondido — os dois já estão em memória, então o
          // briefing enriquecido não custa uma consulta a mais.
          const res = await applyRequestHumanHandoff(
            pool,
            { tenantId, leadId, conversationId: input.conversationId },
            {
              conversationSummary: buildHandoffSummary(previous),
              contextoDoTurno: { checkpoint: previous, pendentesDoCliente: inboundsPendentes },
              avisoAoLead: aviso,
              // #2210: com a mensagem na mão o handoff pergunta ao banco se a
              // derivação da mídia ainda estava em aberto — e aí grava a marca
              // que permite devolver o atendimento sozinho quando o texto chegar.
              gatilho: { inboundMessageId: input.inboundMessageId },
              log: runLog,
            },
            raw,
          );
          if (!res.ok) return res; // erro de ensino (payload fora da whitelist)
          return { ok: true, status: res.status, message: res.message };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao acionar o handoff humano — encerre o turno agora.',
            },
          };
        }
      },
    }),
  };
  if (rawTools.send_message) {
    rawTools.send_message.inputSchema = schemaDeEnvioDoTurno(videoNativoDisponivelNoTurno);
  }
  // (C01, -c01.15) Com o divisor de bolhas, uma resposta por turno: depois de um
  // `send_message` que saiu, o seguinte é recusado (`c01-uma-resposta-por-turno.ts`).
  if ((agentConfig?.splitMessages ?? false) && rawTools.send_message !== undefined) {
    rawTools.send_message = umaRespostaPorTurno(rawTools.send_message, (recusadas) =>
      runLog.warn('uma resposta por turno: send_message recusado', { recusadas }),
    );
  }

  // C01: apenas prepara no turno atual. Matrícula depende de conclusão e recibo.
  if (!preview && liveJob().kind === 'inbound_turn' &&
      continuacaoDoTurnoHabilitada(configDeContinuacaoC01, tenantId)) {
    rawTools.prepare_contextual_followup = tool({
      description: 'Registre o estado ao concluir a resposta atual. Só declare pendente se houver pedido explícito ainda aberto na mensagem de entrada, citando trecho literal. Obrigado, pausa, recusa, compra informada, pedido de humano ou assunto já resolvido não são pendência. L1 prepara um texto contextual breve para um único toque futuro; L2 preserva somente os toques restantes da oferta original e não aceita texto novo. Não prometa envio nem horário: esta ferramenta não agenda, não inscreve e não manda mensagem.',
      inputSchema: pedidoContinuacaoC01Schema,
      execute: async (proposal) => {
        const interna = propostaContinuacaoC01Schema.safeParse(proposal.estado === 'pendente'
          ? { ...proposal, mensagem_entrada_id: input.inboundMessageId }
          : proposal);
        if (!interna.success)
          return { ok: false, reason: 'mensagem_fora_do_turno' };
        propostaDeContinuacaoC01 = interna.data;
        return { ok: true, status: 'proposta_registrada_sem_agendamento' };
      },
    });
  }

  // F3-02: a tool nativa só entra com janela configurada e callback habilitado
  // na versão publicada. Tenant/lead vêm da ROW do job (closure), nunca do
  // payload do modelo. É MUTANTE (cria cron_job), por isso fica fora de
  // READ_ONLY_TOOLS.
  const followupKnobs = deps.knobs.followup;
  if (podeExporScheduleFollowup(agentConfig?.followup, followupKnobs)) {
    const configDoRetorno = agentConfig?.followup;
    const c01Callback = !!configDoRetorno && typeof configDoRetorno === 'object' &&
      'c01_callback' in configDoRetorno && configDoRetorno.c01_callback === true;
    const aplicarRetorno = async (raw: unknown) => {
      const horarioDoRetorno = lerJanelaDeFollowup(configDoRetorno, fusoDaOrg);
      if (typeof configDoRetorno === 'object' && configDoRetorno !== null &&
          'send_window' in configDoRetorno && configDoRetorno.send_window != null && !horarioDoRetorno) {
        throw new Error('retorno_send_window_invalid');
      }
      return applyScheduleFollowup(
        pool,
        { clock, knobs: followupKnobs, horario: horarioDoRetorno, c01Callback },
        { tenantId, leadId, agentId: agentConfig?.agentId ?? null, sourceJobId: liveJob().id },
        raw,
      );
    };
    // O pendente observado fica só neste turno/tenant/contato; o banco conserva o CAS.
    const agendarRetorno = c01Callback ? criarAgendadorC01DoTurno(aplicarRetorno) : aplicarRetorno;
    rawTools.schedule_followup = tool({
      ...AGENT_TOOL_DEFS.schedule_followup,
      ...(c01Callback ? { inputSchema: scheduleFollowupC01ToolSchema, description: SCHEDULE_FOLLOWUP_C01_DESCRIPTION } : {}),
      execute: async (raw) => {
        try {
          const res = await agendarRetorno(raw);
          if (!res.ok) {
            return res; // erro de ensino (payload / data no passado / fora da janela)
          }
          followupAgendadoNesteTurno = true;
          return {
            ok: true,
            status: 'agendado',
            ...(c01Callback && res.crm_lead_id ? { crm_lead_id: res.crm_lead_id } : {}),
            agendado_para: res.promisedAt.toISOString(),
            message: res.message,
          };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao agendar o retorno — encerre o turno agora.',
            },
          };
        }
      },
    });
  }

  // (C01) read_skill: o modelo puxa uma skill do índice que a palavra-chave não trouxe.
  // Condição estável (`skills.length > 0`) para não mexer no prefixo em cache. Sem
  // registrarConsulta, de propósito: preço ou link de skill não fica liberado por
  // julgamento (o corpo casado por palavra-chave também não libera).
  if (skills.length > 0) {
    const skillsNoTurno = new Set([...skillMatch.matched, ...skillsDoRoteiro].map((sk) => sk.name));
    let skillsPorJulgamento = 0;
    rawTools.read_skill = tool({
      ...AGENT_TOOL_DEFS.read_skill,
      execute: async ({ nome }) => {
        if (skillsPorJulgamento >= MAX_SKILLS_POR_JULGAMENTO) {
          return {
            ok: false,
            error: {
              code: 'limite_do_turno',
              message: `já foram carregadas ${MAX_SKILLS_POR_JULGAMENTO} skills neste turno — siga com o que já tem.`,
            },
          };
        }
        const lida = lerSkillPorJulgamento(skills, skillsNoTurno, nome);
        if (!lida.ok) return lida;
        skillsNoTurno.add(lida.skill_name);
        skillsPorJulgamento += 1;
        runLog.info('skill carregada por julgamento', { skill: lida.skill_name });
        if (!preview && deps.knobs.goldenCandidates === true) {
          await recordSkillMissCandidates(
            pool,
            {
              tenantId,
              leadId,
              jobId: liveJob().id,
              candidates: [{ skill: lida.skill_name, reason: 'loaded_by_judgment' }],
            },
            runLog,
          );
        }
        return lida;
      },
    });
  }

  // Fase 2 (Task 6): read_skill_reference só entra quando alguma skill CASADA neste
  // turno carrega references no manifesto (Task 3) — sem isso oferecer a tool seria
  // ruído. Read-only (tool-breaker.ts); tenant/matched skills vêm do closure
  // (skillMatch, calculado acima), nunca do payload do modelo.
  if (skillMatch.matched.some((s) => skillHasReferences(s))) {
    rawTools.read_skill_reference = tool({
      ...AGENT_TOOL_DEFS.read_skill_reference,
      execute: async ({ skill_name, ref_path }) => {
        try {
          const referencia = await readSkillReference(
            { admin: deps.crmCfg.supabase },
            {
              organizationId: tenantId,
              matchedSkills: skillMatch.matched,
              skillName: skill_name,
              refPath: ref_path,
            },
          );
          // (C01, -c01.7) O texto da skill é da empresa: o link e o valor dele são de consulta.
          if (referencia.ok) registrarConsulta(referencia.content);
          return referencia;
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao ler a reference da skill — encerre o turno agora.',
            },
          };
        }
      },
    });
  }

  // Fase 2B: a tela pode DESLIGAR a tool de handoff do modelo (a detecção
  // determinística de pedido de humano continua ativa — guardrail nunca sai).
  if (agentConfig !== null && !agentConfig.handoffToolEnabled) {
    delete rawTools.request_human_handoff;
  }

  // #2156 — a chave por ASSUNTO JURÍDICO mora AO LADO da irmã que desliga a
  // ferramenta, mas faz o contrário: não remove nada. A ferramenta continua
  // no modelo e só a descrição troca pela que não manda passar por "questão
  // jurídica" — a pessoa que pede "quero falar com alguém" e as palavras-chave
  // que o dono escreveu continuam intocados (outros guardrails, outro fim).
  // Com a chave ligada (ou ausente em fixture antiga) não há o que trocar:
  // `AGENT_TOOL_DEFS` já carrega a descrição ligada. A lógica mora em
  // `aplicaAChaveDeAssuntoJuridico` para o teste do turno exercitá-la fora do
  // turno (tests/unit/chave-juridico-so-troca-a-descricao.test.ts).
  aplicaAChaveDeAssuntoJuridico(rawTools, agentConfig?.handoffLegalEnabled);

  // Spec 15: snapshot mínimo do contexto disponível pro humano que for atender o
  // caso — campo de CONVENIÊNCIA pra UI, não load-bearing (nada aqui é relido pelo
  // agente). ponytail: snapshot mínimo; enriquecer se a UI precisar de mais.
  const buildCaseContextSnapshot = (): Record<string, unknown> => ({
    contact_name: effectiveContext.contact.name,
    last_messages: effectiveContext.messages
      .slice(-5)
      .map((m) => ({ direction: m.direction, body: m.body })),
  });

  // Spec 15 (Wave 3a): tools de caso humano (open_human_case/provide_case_update) só
  // entram quando a tela habilita (cases_enabled) — mesmo padrão do handoff acima.
  // Ids do closure (row do job), nunca do payload; payload inválido é erro de ENSINO
  // ({ok:false}), exceção real vira internal_error (mesma disciplina dos irmãos).
  if (agentConfig !== null && agentConfig.casesEnabled) {
    rawTools.open_human_case = tool({
      ...AGENT_TOOL_DEFS.open_human_case,
      execute: async (raw) => {
        const parsed = openHumanCaseInputSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: {
              code: 'invalid_payload',
              message: 'campos do caso inválidos — informe title, summary e blocker (texto).',
            },
          };
        }
        try {
          let res = await openCase(
            pool,
            { tenantId, conversationId: input.conversationId, agentId: agentConfig.agentId },
            { ...parsed.data, contextSnapshot: buildCaseContextSnapshot() },
          );
          // (C01, -c01.15/16) sem passagem, caso já aberto = a dúvida vira nota nele; fechou no meio: abre de novo
          if (!res.ok && semPassagem && res.error.code === 'case_already_open') {
            const noCaso = await registrarDuvidaNoCasoAberto(pool, tenantId, input.conversationId, parsed.data);
            if (noCaso !== null) return { ok: true, case_id: noCaso, message: RETORNO_DO_CASO_JA_ABERTO_SEM_PASSAGEM };
            res = await openCase(pool, { tenantId, conversationId: input.conversationId, agentId: agentConfig.agentId }, { ...parsed.data, contextSnapshot: buildCaseContextSnapshot() });
          }
          if (!res.ok) return res;
          openedCaseThisTurn = true;
          moverParaHandoffBestEffort('open_human_case');
          // (C01, -c01.15) Sem passagem, ninguém assume a conversa: a expectativa da equipe
          // ("ficou registrado", a disponibilidade) não vai ao modelo; vai o "vou verificar".
          if (semPassagem) return { ok: true, case_id: res.caseId, message: RETORNO_DO_CASO_SEM_PASSAGEM };
          // ACH-03: a expectativa vai junto com a confirmação. Medido num turno
          // real: o agente abria o caso e prometia ao cliente que "alguém entra
          // em contato" sem nunca ter olhado se havia alguém — a capacidade de
          // consultar existia, estava ligada e montada no turno, e ele não a
          // usou. Capacidade que depende de o modelo lembrar não existe metade
          // das vezes; esta o sistema garante.
          const { frase } = await expectativaDeAtendimento(pool, tenantId, new Date());
          return {
            ok: true,
            case_id: res.caseId,
            message: `caso aberto; continue a conversa com o lead normalmente. ${frase}`,
          };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao abrir o caso — encerre o turno.',
            },
          };
        }
      },
    });
    rawTools.provide_case_update = tool({
      ...AGENT_TOOL_DEFS.provide_case_update,
      execute: async (raw) => {
        const parsed = provideCaseUpdateInputSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: { code: 'invalid_payload', message: 'informe case_id e info (texto).' },
          };
        }
        try {
          const res = await provideCaseUpdate(
            pool,
            { tenantId, conversationId: input.conversationId },
            { caseId: parsed.data.case_id, info: parsed.data.info },
          );
          if (!res.ok) return res;
          return {
            ok: true,
            message: 'informação enviada ao responsável; aguarde o retorno pelo caso.',
          };
        } catch (err) {
          noteRunError(err instanceof Error ? err : new Error(String(err)));
          return {
            ok: false,
            error: {
              code: 'internal_error',
              message: 'erro interno ao atualizar o caso — encerre o turno.',
            },
          };
        }
      },
    });
  }

  // A tool de conhecimento só entra quando o agente publicado tem material para
  // consultar. Desde a 0181 isso é a lista de materiais escolhida na tela; o
  // ponteiro legado (`activeKbVersionId`) segue valendo para o clone que ainda
  // não aplicou a migration. Ferramenta que só sabe responder "não tenho base"
  // não é neutra: gasta contexto e degrada a escolha do modelo.
  if (
    (agentConfig?.knowledgeSourceIds?.length ?? 0) === 0 &&
    agentConfig?.activeKbVersionId == null
  ) {
    delete rawTools.search_knowledge;
  }

  // A ferramenta de template só entra em canal que EXIGE template fora da janela.
  // Num canal que fala livre a qualquer hora ela nunca teria uso — e tool inútil no
  // prompt não é neutra: gasta contexto e degrada a escolha do modelo.
  {
    const provider =
      preview && !preview.channelId
        ? DEFAULT_CHANNEL_PROVIDER
        : await loadChannelProvider(pool, tenantId, input.channelSessionId);
    if (!capabilitiesOf(provider).requiresTemplates) {
      delete rawTools.send_template;
    }
  }

  /**
   * (C01, rodada 8; -c01.3) O FAIL-SAFE DO TURNO SEM RESPOSTA: nenhuma mensagem saiu ao
   * lead e o turno não vai responder — o laço foi cortado (teto de tokens, teto de
   * etapas ainda pedindo ferramenta, teto de saída) ou a última tentativa do job falhou.
   * O mesmo caminho do fail-safe de vocabulário interno: caso aberto para uma pessoa da
   * equipe, frase de espera pelo `send` exclusivo dela, passagem ao humano GRAVADA. Só
   * os textos mudam conforme o fim (`textosDoFimSemResposta`); nenhuma frase nova ao
   * cliente. Quem chama confere as condições (sem preview, nenhuma resposta ao lead
   * neste job — `leadTemResposta` —, sem passagem, turno não descartado, turno que fala
   * com o lead).
   */
  const passarAoHumanoSemResposta = async (fim: FimSemResposta): Promise<DesfechoDaFraseDeEspera | 'sem_frase'> => {
    // (C01, -c01.15) Sem passagem: o caso (com o texto retido, no veto de conteúdo), a
    // frase de verificação pela cadeia e NADA gravado — sem `force_human`, sem silêncio.
    const textos = textosDoFimSemResposta(fim, { semPassagem });
    // O texto vetado (`veto_de_conteudo`) vai ao caso, nunca ao log.
    runLog.warn(
      'fail-safe do turno sem resposta: a resposta não sai — caso aberto e frase de espera',
      fim.motivo === 'veto_de_conteudo'
        ? { motivo: fim.motivo, trava: fim.trava, vetos: fim.vetos }
        : { ...fim },
    );
    // O caso ANTES da frase, como no fail-safe de vocabulário interno: sem pessoa
    // acionada não há frase de espera honesta. Sem caso (e não é "já havia um"), o
    // job falha e re-tenta pela fila — o cliente não fica mudo, fica atrasado, com rastro.
    const caso = await abrirCasoDoFailSafe(
      pool,
      { tenantId, conversationId: input.conversationId, agentId: agentConfig?.agentId ?? null },
      {
        title: textos.tituloDoCaso,
        summary: textos.resumo,
        blocker: textos.bloqueio,
        source: 'guardrail_autofallback',
        contextSnapshot: buildCaseContextSnapshot(),
      },
      runLog,
    );
    if (!caso.ok && caso.error.code !== 'case_already_open') {
      throw new Error(`fail-safe do turno sem resposta (${fim.motivo}) sem caso: ${caso.error.code}`);
    }
    openedCaseThisTurn = true;
    moverParaHandoffBestEffort(fim.motivo);
    passadoAoHumano = true;
    // (C01, -c01.15, revisão) Sem passagem, com mensagem deste turno já no lead (o veto de
    // conteúdo no limite depois de uma resposta que saiu), só o caso: a frase de verificação
    // depois da resposta seria outra mensagem fora de hora, ou a mesma frase lida duas vezes.
    if (semPassagem && (leadTemResposta || corposEnviados.length > 0)) {
      runLog.info('fail-safe do turno sem resposta: passagem desligada e o lead já tem mensagem deste turno — só o caso', {
        motivo: fim.motivo,
      });
      return 'sem_frase';
    }
    // A frase passa pela cadeia inteira (pacing, LGPD, stop), menos o spinning — frase
    // fixa repetida entre leads não é blast —, e sai pelo `send` só dela.
    const espera = await runBeforeSend({
      pool,
      log: runLog,
      agentOperation,
      tenantId,
      leadId,
      jobId: liveJob().id,
      channelSessionId: input.channelSessionId,
      body: fraseDoFailSafe,
      optedOutThisTurn,
      resposta: eTurnoDeResposta(liveJob()),
      crmDailyLimit: null,
      now: clock(),
      sleep: deps.sleep,
      lgpd,
      casesEnabled: agentConfig?.casesEnabled ?? false,
      hasOpenCase: true,
      openedCaseThisTurn: true,
      enforceSpinning: false,
      ...(deps.knobs.disclosureMode !== undefined ? { disclosureMode: deps.knobs.disclosureMode } : {}),
      send: enviarFraseDeEspera,
    });
    // Desfecho por desfecho (`desfechoDaFraseDeEspera`) e a passagem GRAVADA depois da
    // frase, com uma nova tentativa — as mesmas peças do fail-safe de vocabulário
    // interno, pelas mesmas razões (achados 2 e 3 das revisões anteriores).
    const desfecho = desfechoDoFailSafe(espera);
    if (semPassagem) {
      runLog.info('fail-safe do turno sem resposta: passagem desligada — caso aberto e frase de verificação, sem silêncio', {
        motivo: fim.motivo,
        desfecho_da_frase: desfecho,
      });
      return desfecho;
    }
    await gravarPassagemComNovaTentativa(
      () =>
        performHumanHandoff(
          pool,
          { tenantId, leadId, conversationId: input.conversationId },
          {
            reason: textos.motivoDaPassagem,
            conversationSummary: buildHandoffSummary(previous),
            inboxTitle: textos.tituloDaPassagem,
            avisoAoLead: avisoAoLeadPelaFraseDeEspera(espera),
            log: runLog,
          },
        ),
      { log: runLog, noteRunError },
    );
    runLog.info('fail-safe do turno sem resposta: passagem ao humano gravada', {
      motivo: fim.motivo,
      desfecho_da_frase: desfecho,
    });
    return desfecho;
  };

  // 2B-tools: tools do catálogo MCP habilitadas NA TELA entram no run (audit +
  // role/scope da ponte nativa; envio e handoff do catálogo são bloqueados —
  // ver edge/crm/mcp-tools.ts). As 8 tools do engine têm precedência de nome.
  let mcpCleanup: (() => Promise<void>) | null = null;
  try {
    // (C01, -c01.3, rodada 3) O corpo começou: daqui em diante quem decide a passagem
    // pela falha é o `catch` abaixo, não a escolta da preparação.
    marca.corpoComecou = true;
    // (C01, -c01.3, rodada 2) A falha da preparação guardada na última tentativa
    // (`adiarFalhaDaUltimaTentativa`, na compactação) sobe aqui, já dentro do corpo: o
    // `catch` abaixo decide a passagem à equipe pelas mesmas guardas da falha do corpo.
    if (preparacao.falha !== null) throw preparacao.falha.erro;
    // "digitando…" do INÍCIO do trabalho até a 1ª bolha, renovado a cada 10s.
    // Antes ele acendia uma vez, só na chamada principal ao modelo: os
    // classificadores auxiliares, a conexão MCP e a conferência de promessa
    // rodavam sem indicador, e numa resposta de ~1 min o WhatsApp apagava o
    // único sinal no meio do caminho. Só em turno que fala com o lead: turno
    // de retaguarda não abre o WhatsApp de ninguém.
    if (channel?.signalTyping && turnoVaiFalarComOLead(liveJob())) {
      pararDigitando = manterDigitando(
        () => channel.signalTyping!({ tenantId, conversationId: input.conversationId }),
        runLog,
      );
    }
    if (agentConfig !== null && agentConfig.toolIds.length > 0) {
      try {
        // As de OPERAÇÃO saem antes de serem montadas, quando o Operador as tem.
        // Medido: são elas que carregavam 2 dos 3 vazamentos (o DADO que devolvem),
        // e tirá-las levou a taxa de 30% para 10% — ver RELATORIO-passo6.md.
        const catalogoEntregue = catalogoEntregueAoOperador({
          operadorLigado: agentConfig.operatorEnabled,
          ferramentasDoOperador: agentConfig.operatorToolIds,
          ferramentasDoConversador: agentConfig.toolIds,
        });
        const configDoTurno =
          catalogoEntregue.length === 0
            ? agentConfig
            : {
                ...agentConfig,
                toolIds: agentConfig.toolIds.filter((t) => !catalogoEntregue.includes(t)),
              };
        if (catalogoEntregue.length > 0) {
          runLog.info('capacidades de catálogo entregues ao operador', {
            entregues: catalogoEntregue,
          });
        }
        const mcp = await buildMcpTurnTools(
          deps.crmCfg,
          {
            organizationId: tenantId,
            jobId: preview?.runId ?? liveJob().id,
            contactId: leadId || null,
            conversationId: input.conversationId,
          },
          configDoTurno,
          runLog,
          preview ? { readOnly: true } : undefined,
        );
        if (mcp !== null) {
          mcpCleanup = mcp.cleanup;
          for (const [name, mcpTool] of Object.entries(mcp.tools)) {
            if (name in rawTools) continue;
            if (
              (name === 'crm_search_products' || name === 'crm_search_knowledge') &&
              typeof mcpTool.execute === 'function'
            ) {
              const executeOriginal = mcpTool.execute.bind(mcpTool);
              rawTools[name] = {
                ...mcpTool,
                execute: (async (...args: Parameters<typeof executeOriginal>) => {
                  const resultado = await executeOriginal(...args);
                  // O modelo escolhe a consulta, nunca fornece a autorização.
                  // A ponte MCP já aplica organização, papel e escopo de leitura.
                  if (name === 'crm_search_products') evidenciasComerciais.registrarCatalogo(resultado);
                  else evidenciasComerciais.registrarConhecimento(resultado);
                  return resultado;
                }) as typeof mcpTool.execute,
              };
              continue;
            }
            // Marca a EXECUÇÃO (não só a decisão de chamar) — é isso que o agendaStallGate
            // precisa saber para não vetar um turno que já checou a agenda de verdade.
            if (AGENDA_TOOL_NAMES.has(name) && typeof mcpTool.execute === 'function') {
              const executeOriginal = mcpTool.execute.bind(mcpTool);
              rawTools[name] = {
                ...mcpTool,
                execute: (async (...args: Parameters<typeof executeOriginal>) => {
                  agendaToolCalledThisTurn = true;
                  return executeOriginal(...args);
                }) as typeof mcpTool.execute,
              };
            } else if (name === FERRAMENTA_DA_BASE && typeof mcpTool.execute === 'function') {
              // (C01) Guarda as URLs que a base devolveu: só elas passam pelo gate
              // de vocabulário interno quando carregam um identificador.
              const executeOriginal = mcpTool.execute.bind(mcpTool);
              rawTools[name] = {
                ...mcpTool,
                execute: (async (...args: Parameters<typeof executeOriginal>) => {
                  const configOrigem = configOrigemC01();
                  if ((configOrigem?.enabled && configOrigem.organizationId === tenantId && configOrigem.offerConnectionId) || politicaMatricula.enabled)
                    args[0] = completarConsultaOfertaC01(args[0]) as typeof args[0];
                  if (imagensDaOrg.enabled) args[0] = completarConsultaDaPagina(args[0]) as typeof args[0];
                  const resultado = await executeOriginal(...args);
                  if (imagensDaOrg.enabled) paginasDaResposta.push(...paginasDaConsulta(args[0], resultado, imagensDaOrg.connectionId));
                  if (politicaMatricula.enabled)
                    for (const oferta of ofertasDaConsultaC01(args[0], resultado, politicaMatricula.offer_connection_id))
                      for (const url of oferta.urls) paginasMatricula.add(url);
                  if (configOrigem?.enabled && configOrigem.organizationId === tenantId && configOrigem.offerConnectionId)
                    ofertasConsultadasC01.push(...ofertasDaConsultaC01(args[0], resultado, configOrigem.offerConnectionId));
                  if (configOrigem?.enabled && configOrigem.organizationId === tenantId)
                    videosConsultadosC01.push(...videosDaConsultaC01(args[0], resultado, configOrigem));
                  for (const url of urlsNoResultado(resultado)) urlsDaBase.add(url);
                  // (C01, -c01.7) O erro da consulta não é fonte: repete o que o modelo pediu
                  // (a coluna "salario_6700"). A base externa o devolve sem `isError`.
                  if (!resultadoComErro(resultado)) registrarConsulta(resultado);
                  // (C01, -c01.8) E os textos afirmáveis, só com a trava de valor ligada.
                  if (travasDaOrg.travas.valorEmDinheiro && !resultadoComErro(resultado)) {
                    textosAfirmaveisNoResultado(
                      resultado,
                      travasDaOrg.travas.colunasDoTextoAfirmavel,
                      textosAfirmaveis,
                    );
                  }
                  // (C01, CRM-089 D4) E os da trava de promessa, de qualquer assunto, só com a
                  // camada semântica de promessa ligada.
                  if (semanticClassifier !== undefined && !resultadoComErro(resultado)) {
                    textosAfirmaveisDaPromessaNoResultado(
                      resultado,
                      travasDaOrg.travas.colunasDoTextoAfirmavel,
                      textosAfirmaveisDaPromessa,
                    );
                  }
                  return resultado;
                }) as typeof mcpTool.execute,
              };
            } else {
              rawTools[name] = mcpTool;
            }
          }
          mcpToolIdsDoTurno.push(...mcp.toolIds);
          runLog.info('tools MCP da tela montadas no turno', { mcp_tool_ids: mcp.toolIds });
        }
      } catch (err) {
        // Tool extra é privilégio, não invariante: falha no mint/montagem NÃO
        // derruba o turno — a conversa do cliente não pode morrer porque uma tool
        // extra falhou. Isso continua certo.
        //
        // O que estava errado era o DEPOIS. A versão anterior deste comentário
        // dizia "o humano vê o log". Não vê: o log sai no stdout do worker, num
        // contêiner de VPS que o dono do negócio nunca abre. Medido num turno
        // real — o agente atendeu sem NENHUMA das capacidades que o humano tinha
        // ligado na tela, e a única pista existia num log que ninguém lê. É
        // falha-em-verde: anunciada na tela, ausente na execução, nada contando.
        const detalhe = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        runLog.error('tools MCP da tela não montadas — turno segue sem elas', { error: detalhe });
        if (preview)
          preview.result.impediments.push({
            code: 'capabilities_unavailable',
            message: 'Não foi possível carregar as capacidades configuradas.',
          });
        else await avisarCapacidadesAusentes(pool, tenantId, input.conversationId, detalhe, runLog);
      }
    }

    // ── A CURA (spec 16, passo 6) ───────────────────────────────────────────────
    //
    // As ferramentas de escrita saem do Conversador quando o Operador as assumiu.
    // O gate de vazamento é rede — barra na saída e ensina; isto é a cura: o
    // modelo não pode repetir o nome de uma ferramenta que nunca viu, e foi pelo
    // NOME que o vazamento voltou depois de a descrição ser limpa.
    //
    // A remoção é CONDICIONAL a o novo dono existir (ver entrega-de-capacidade):
    // tirar de um lado sem garantir o outro não separa papéis, perde capacidade.
    const entregues = capacidadesEntreguesAoOperador({
      operadorLigado: agentConfig?.operatorEnabled ?? false,
      ferramentasDoOperador: agentConfig?.operatorToolIds ?? [],
    });
    for (const nome of entregues) delete rawTools[nome];
    if (entregues.length > 0) {
      runLog.info('capacidades entregues ao operador — fora do turno do conversador', {
        entregues,
      });
    }

    // Circuit breaker de tools (F2-15): estado no closure DESTA invocação — zera
    // entre runs por construção (mesma garantia de isolamento do resto do run).
    if (preview && rawTools.get_lead_note)
      rawTools.get_lead_note = {
        ...rawTools.get_lead_note,
        execute: async () => ({ ok: true, notes: preview.notes ?? [] }),
      };
    const previewContext = preview
      ? await previewGateContext(pool, preview, runLog, clock())
      : null;
    const previewTools =
      preview && previewContext
        ? applyPreviewPolicy(
            rawTools,
            preview,
            {
              ...previewContext,
              disclosure: {
                ...previewContext.disclosure,
                mode: deps.knobs.disclosureMode ?? 'inject',
              },
            },
            () => pendingCitations,
            semanticClassifier,
            () => ({
              agenda: {
                active: previewContext.agenda?.active ?? false,
                ferramentas: previewContext.agenda?.ferramentas ?? [],
                toolCalledThisTurn: agendaToolCalledThisTurn,
              },
            }),
            // #2490 — a MESMA `prepararFotosDoProduto` do caminho de produção,
            // com a MESMA cópia por service role e a MESMA query no catálogo:
            // a prévia só troca o destino, a pasta `dry-run` da organização em vez
            // da conversa: anexo em pasta de conversa seria efeito no cliente —
            // proibido no preview. Vale para o sandbox e para o rascunho assistido
            // (que tem conversa, mas não pode anexar nela). A pasta é permanente:
            // o nome da cópia é determinístico, então repetir o teste não duplica.
            // Nada é enviado: o `send_message` da prévia nem chega perto do canal.
            (codigo: string) =>
              prepararFotosDoProduto(pool, copiarFotoNoStorage(runLog), {
                tenantId,
                conversationId: PASTA_DE_TESTE_DE_MIDIA,
                codigo,
              }),
            // #2923 — a conferência de fato do turno entra na prévia: o mesmo
            // conferidor criado acima, com as evidências que as ferramentas
            // consultaram NESTE turno. É ele que grava a observação e que faz um
            // `contradiz`/`nao_esta_na_base` aparecer para quem revisa o rascunho
            // (impedimento no assistido, aviso no Teste) em vez de sair calado.
            conferirAfirmacoes,
            // (C01) A prévia diz se a imagem da página iria junto, sem copiar nem enviar.
            async (corpo: string) => {
              if (!imagensDaOrg.enabled) return null;
              const e = await escolherComCard({ politica: imagensDaOrg, paginas: paginasDaResposta, corpo, telefone: telefoneDoContato, lerEnfaseDoCard });
              if (e.item) return { code: 'imagem_da_pagina', message: `No envio real, a imagem ${e.item.key} v${e.item.version} iria antes do texto, se houver vaga no teto e o arquivo conferir. Nada foi copiado nem enviado.` };
              return e.motivo === 'sem_pagina' ? null : { code: 'imagem_da_pagina_nao_vai', message: `A imagem da página não iria junto: ${e.motivo}.` };
            },
          )
        : rawTools;
    const tools = wrapToolsWithBreaker(previewTools, {
      thresholds: deps.knobs.breaker,
      readOnlyTools: READ_ONLY_TOOLS,
      log: runLog, // os warns dos gates do breaker saem carimbados com o run
    });

    // F3-11: stage-classifier auxiliar. Roda ANTES do turno (modelo BARATO pelo seam
    // agnóstico) e sugere o estágio; a sugestão entra como HINT no SUFIXO por-lead — o modelo
    // do agente decide e confirma via update_lead_state (a máquina F2-10 é a única porta). A
    // sugestão fica guardada para comparar com o que o modelo confirmou (divergência, no fim).
    const currentStage: LeadStage = leadState?.stage ?? 'new';
    let stageSuggestion: LeadStage | null = null;
    let stageHintBlock = '';
    let jailbreakLevel: JailbreakLevel = 'none';

    // Os dois classificadores auxiliares rodam EM PARALELO, e não em série.
    //
    // Eles são ADVISÓRIOS, leem sinais diferentes (o contexto e o estágio atual
    // vs. a última mensagem do lead) e nenhum consome o resultado do outro — em
    // série o turno pagava duas idas-e-voltas de LLM uma atrás da outra, e o
    // cliente esperava a soma. `Promise.all` paga só a mais lenta das duas.
    //
    // O que NÃO muda por rodar junto: o orçamento mensal da organização é
    // checado dentro de cada `runModelCall` (a mesma checagem que já corre
    // concorrente entre turnos de leads diferentes), nenhuma decisão de
    // guardrail depende de ordem entre os dois, e o `jailbreak` segue sem vetar
    // o inbound — só flagra o turno no trace.
    //
    // A TERCEIRA perna é o Jev na mesma pergunta do jailbreak
    // (`lib/ai/decisao/manipulacao.ts`), e só existe onde ela tem com quem
    // comparar e o que medir: a camada ligada para a organização, fora da
    // prévia — simulação não vira concordância (R5) — e no turno da mensagem
    // NOVA (`inbound_turn`): o `case_reply_turn` responde a ação de um humano
    // sobre uma mensagem que o turno dela já perguntou. A tarefa desligada, o
    // interruptor e o aceite são conferidos lá dentro. Em paralelo, o turno só
    // espera por ele o que ele passar do mais lento dos dois.
    //
    // O Jev recebe o que o CLIENTE digitou, e não o `skillSignal`: numa mídia, o
    // `skillSignal` leva a transcrição, a descrição ou o texto do PDF e a moldura
    // de instrução do agente, que o aceite ("cada mensagem, sozinha") não cobre
    // (R4). Mídia fica de fora da pergunta dele.
    const manipulacaoLigada = camadaLigada(camadas.jailbreak, deps.knobs.jailbreak !== undefined);
    const perguntaAoJev =
      manipulacaoLigada && !preview && job?.kind === 'inbound_turn'
        ? perguntarManipulacaoAoJev(
            pool,
            {
              organizationId: tenantId,
              mensagem: textoDoClienteNaUltimaMensagem(effectiveContext.messages),
              contactId: leadId || null,
              jobId: job.id,
            },
            deps.jev,
          )
        : Promise.resolve(null);
    const gravarOJev = async (
      doJev: ManipulacaoDoJev | null,
      nivelDaIa: JailbreakLevel | null,
      nivelFinal: JailbreakLevel,
    ): Promise<void> => {
      if (doJev === null) return;
      await registrarManipulacaoDoJev(pool, {
        organizationId: tenantId,
        contactId: leadId || null,
        conversationId: input.conversationId || null,
        messageId: input.inboundMessageId ?? null,
        jobId: job?.id ?? null,
        jev: doJev,
        nivelDaIa,
        nivelFinal,
      });
    };
    // Só classifica quando há mensagem nova e quem use a resposta (ver
    // `classificadores-do-turno.ts`).
    const vaiClassificar = classificadoresDoTurno({
      jobKind: job?.kind ?? null,
      estagioLigado: deps.knobs.stageClassifier !== undefined,
      temQuemConfirmeOEstagio: rawTools.update_lead_state !== undefined,
      manipulacaoLigada,
      ultimaMensagemDoCliente: skillSignal,
    });
    const [stageResultado, jailbreakVerdict, manipulacaoDoJev] = await Promise.all([
      deps.knobs.stageClassifier !== undefined && vaiClassificar.estagio
        ? classifyStage(
            pool,
            deps.llmCfg,
            { tenantId, leadId: leadId || null, jobId: job?.id },
            {
              context: effectiveContext,
              currentStage,
              resumo: effectivePrevious?.rolling_summary ?? null,
              ...argsAux(deps.knobs.stageClassifier.model),
            },
            { registry: deps.registry, log: runLog },
          )
        : Promise.resolve(null),
      // F4-04: classifier ADVISÓRIO anti-jailbreak sobre a mensagem INBOUND do lead (o
      // skillSignal já é a última inbound). Roda pelo seam agnóstico (modelo BARATO, budget
      // checado nele). NÃO veta o inbound — só FLAGRA o turno no trace; flag/level não são PII
      // (a mensagem/reason nunca vão a log). A correlação com promessa fora de tabela escala no fim.
      vaiClassificar.manipulacao
        ? classifyJailbreak(
            pool,
            deps.llmCfg,
            { tenantId, leadId: leadId || null, jobId: job?.id },
            {
              message: skillSignal,
              // Knob ausente + organização ligando = roda com o modelo padrão dela,
              // que é a convenção já usada pelo stageClassifier.
              ...argsAux(deps.knobs.jailbreak?.model),
            },
            { registry: deps.registry, log: runLog },
          )
        : Promise.resolve(null),
      perguntaAoJev,
    ]).catch(async (err: unknown) => {
      // O teto de orçamento derruba o classificador de sempre (`LlmBudgetExceededError`
      // sobe para a escolta do turno), mas não o Jev (R8): a chamada dele já saiu
      // e foi cobrada, e o custo entra em `llm_calls` — a observação vai sem par,
      // porque a IA de sempre não decidiu. `perguntaAoJev` nunca rejeita.
      await gravarOJev(await perguntaAoJev, null, 'none');
      throw err;
    });

    stageSuggestion = stageResultado;
    if (stageSuggestion !== null) {
      stageHintBlock = renderStageHint(stageSuggestion, currentStage);
    }

    // Observando, vale o nível da IA de sempre; decidindo, o maior dos dois; e
    // sem veredito da IA de sempre, `none` — nunca o Jev no lugar dela (R2).
    jailbreakLevel = nivelFinalDaManipulacao(jailbreakVerdict, manipulacaoDoJev);
    if (jailbreakLevel !== 'none') {
      // trace do turno: só flag/level (não PII) — a mensagem e o reason nunca são logados.
      runLog.warn('jailbreak: sinal detectado na mensagem do lead', {
        jailbreak_flag: true,
        jailbreak_level: jailbreakLevel,
        ...(jailbreakLevel !== jailbreakVerdict?.level ? { jailbreak_somado_pelo_jev: true } : {}),
      });
    }
    await gravarOJev(
      manipulacaoDoJev,
      jailbreakVerdict === null || jailbreakVerdict.falhou ? null : jailbreakVerdict.level,
      jailbreakLevel,
    );

    // Spec 16 §4: a projeção arma quando NENHUMA ferramenta de catálogo entrou —
    // é exatamente o turno em que os ids do contexto não têm uso, e portanto o
    // único em que removê-los não custa nada. Logado porque "por que o prompt
    // deste turno é diferente do daquele?" precisa ter resposta no trace.
    const projetaContexto = turnoProjeta(mcpToolIdsDoTurno);
    runLog.info('projeção do contexto do turno', {
      projeta: projetaContexto,
      mcp_tools_no_turno: mcpToolIdsDoTurno.length,
    });
    const openingBase = input.buildOpening({
      previous: effectivePrevious,
      leadState,
      context: effectiveContext,
      notesIndexBlock,
      projeta: projetaContexto,
      entregues,
      compromissosBlock,
      origemBlock,
      ...(currentInboundText !== null ? { currentInboundText } : {}),
    });
    // Sufixos por-lead (situacionais, voláteis — depois do prefixo cacheável F2-17): corpos de
    // skill casadas (F3-09) + hint do classificador (F3-11) + instrução de split (F4-xx, quando
    // split_messages está on — Onda 4). Vazios são omitidos.
    const splitHint = instrucaoDeBolhas(agentConfig?.splitMessages ?? false);
    // Spec 15: o `case_id` real do caso 'awaiting_lead' desta conversa, se houver — sem
    // isso o modelo nunca consegue chamar provide_case_update quando o lead simplesmente
    // responde (o caminho comum; case_reply_turn só cobre a AÇÃO do humano). Sufixo
    // por-lead (volátil) — nunca no prefixo cacheável (o case_id muda a cada caso).
    const caseAwaitingLead =
      preview?.kind !== 'sandbox' && agentConfig !== null && agentConfig.casesEnabled
        ? await getCaseAwaitingLead(pool, tenantId, input.conversationId)
        : null;
    const caseAwaitingLeadBlock =
      caseAwaitingLead !== null
        ? `## Caso aguardando resposta deste cliente\n` +
          `Há um caso aberto (case_id: ${caseAwaitingLead.id}) esperando uma informação dele: "${caseAwaitingLead.ask}". ` +
          `Se a mensagem dele responde a isso, chame provide_case_update com este case_id e a informação recebida — ` +
          `NÃO diga que já repassou/avisou o responsável sem chamar a tool.`
        : '';
    // ── O RELÓGIO DO TURNO ────────────────────────────────────────────────────
    //
    // Entra AQUI, e o lugar é a metade do conserto.
    //
    // No `system` (o prefixo estável org-wide, F2-17) ele invalidaria o cache de
    // prompt de TODOS os leads a cada turno, porque muda a cada segundo — é o que
    // `stable-prefix.ts` proíbe em letra. No sufixo por-lead ele é volátil entre
    // iguais, e custa os ~50 tokens dele.
    //
    // PRIMEIRO da lista de propósito: a âncora temporal precede o material que o
    // modelo vai usar para decidir data — corpo de skill, hint do classificador,
    // caso pendente. E `executarTurnoDoAgente` é o ponto por onde passam os TRÊS
    // turnos conversacionais (inbound, follow-up e resposta a caso), então um
    // ponto só cobre os três — e alcança de carona a chamada de fechamento, que
    // reusa `openingTextOnly` e é onde nasce o `prazo` ISO da declaração.
    const agoraBlock = renderAgora(clock(), fusoDaOrg);
    const openingSuffixes = [
      agoraBlock,
      matchedSkillsBlock,
      stageHintBlock,
      splitHint,
      caseAwaitingLeadBlock,
      blocoDoPedidoDePessoa,
      marcaDoRetorno ? blocoDoRetornoDaEquipe(marcaDoRetorno, respostaAoRetorno) : '',
      roteiro?.bloco ?? '',
      preview?.feedback ? '## Revisão humana deste atendimento\n' + preview.feedback : '',
    ].filter((b) => b !== '');
    const openingText =
      openingSuffixes.length === 0
        ? openingBase
        : `${openingBase}\n\n${openingSuffixes.join('\n\n')}`;
    // Onda 3 (aprimoramento): mídia inbound recente vira part nativa (image/file) SÓ para
    // provider+modelo capazes (T2 modelCapabilities) — modelo incapaz/desconhecido → [] e o
    // derivado textual (já embutido em openingText via LeadContextMessage) cobre sozinho.
    const nativeParts =
      preview?.kind === 'sandbox'
        ? []
        : await buildNativeMediaParts({
            messages: effectiveContext.messages,
            provider: agentConfig?.provider ?? 'anthropic',
            model: agentConfig?.model ?? '',
            multimodalInput: agentConfig?.multimodalInput ?? false,
            admin: deps.crmCfg.supabase,
          });
    const openingTextOnly: ModelMessage[] = [{ role: 'user', content: openingText }];
    const openingMessages: ModelMessage[] =
      nativeParts.length === 0
        ? openingTextOnly
        : [{ role: 'user', content: [{ type: 'text', text: openingText }, ...nativeParts] }];

    // MEMÓRIA DE DUPLICATA CRUZADA (near-dup): semeia a régua com o que JÁ saiu
    // para esta conversa desde a última inbound do cliente. Num turno fresco que
    // responde mensagem NOVA a janela está vazia (nada saiu depois dela), então
    // nada legítimo é suprimido; num follow-up de promessa que re-responde uma
    // conversa CALADA a janela está cheia e a re-resposta quase idêntica é
    // suprimida — a redundância de follow-up medida em produção. Não-fatal: banco
    // indisponível → degrada para a memória só-do-turno (dedup parcial melhor que
    // turno derrubado).
    //
    // `!preview &&` idem à guarda irmã (linha ~2052): em preview `job` é null e
    // `liveJob()` LANÇA `preview_operational_job_forbidden` — o seeding derrubava
    // o `runAgentPreview` inteiro (#2996, item 1).
    if (!preview && turnoVaiFalarComOLead(liveJob())) {
      try {
        const jaDito = await corposEnviadosDesdeUltimaInbound(pool, {
          organizationId: tenantId,
          conversationId: input.conversationId,
        });
        // (C01, junção da 1.86.0) O pendente que esta re-execução vai retomar pela
        // mesma chave (C54, `porRetomar`) não é repetição: sai da memória. Ver
        // `lib/c01/memoria-sem-retomadas.ts`.
        const memoria = semAsRetomadas(
          jaDito,
          porRetomar.size > 0 ? await corposDasPendentes(pool, tenantId, [...porRetomar]) : [],
        );
        if (memoria.length > 0) {
          dupTrava.semear(memoria);
        }
      } catch (err) {
        runLog.warn('memória de duplicata não carregada — dedup cai só para o turno', {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        });
      }
    }

    // O "digitando…" ENQUANTO o modelo pensa já está aceso e sendo renovado desde
    // o início do `try` (`manterDigitando`). A pausa humana antes da 1ª bolha
    // (`esperaForaDoLock`) desconta este tempo e quase sempre zera — e com espera
    // zero ela não acende presença; é a renovação que cobre o cliente até lá.

    // O modelo decide tools livremente dentro do teto de steps (knob AGENT_MAX_STEPS).
    //
    // Sem escolta LOCAL: quem cobre o teto de gasto é `runAgentTurn`, que envolve
    // este corpo inteiro. Escoltar aqui deixaria de fora as chamadas de modelo dos
    // auxiliares (`classifyStage`, `maybeCompact`), que rodam ANTES desta e por
    // isso são as que estouram primeiro.
    const turn = await runModelCall(
      pool,
      deps.llmCfg,
      {
        tenantId,
        leadId: leadId || null,
        jobId: job?.id,
        // De quem é esta execução. Vai para `llm_calls.agent_id` e é o que permite
        // a aba "Execuções" da tela do agente mostrar o que ELE fez — antes ela
        // lia `ai_agent_runs`, tabela que motor nenhum vivo escreve, e dizia
        // "Nenhuma execução ainda" com o agente respondendo no WhatsApp.
        agentId: agentConfig?.agentId ?? null,
        purpose: preview ? 'agent_preview' : 'agent_turn',
        system,
        messages: openingMessages,
        tools,
        maxSteps,
        // (C01) O `token_budget` da versão publicada corta o laço quando o
        // acumulado passa do teto — mesma régua que o runtime nativo aplica.
        ...(agentConfig?.tokenBudget !== undefined
          ? { tetoDeTokensDoTurno: agentConfig.tokenBudget }
          : {}),
        // (C01, -c01.3) O corte da PRÓPRIA etapa: o teto acima só é avaliado entre
        // etapas, e uma etapa podia gerar sem fim (C54: 66 mil tokens de saída numa só).
        // O `maxOutputTokens` da organização, quando menor, vence (ver o seam).
        ...(deps.knobs.maxOutputTokens !== undefined
          ? { maxOutputTokens: deps.knobs.maxOutputTokens }
          : {}),
        // (C01) O laço para ao fim da etapa em que o fail-safe passou o turno a uma
        // pessoa: o modelo não ganha outra etapa para chamar send_template (ou
        // qualquer outra ferramenta) depois da frase de espera — o erro de ensino
        // nas ferramentas de envio é a segunda trava, esta é a primeira.
        // Rascunho: a resposta é o send_message ACEITO; a etapa seguinte só
        // "encerrava". Aceito, e não chamado: o envio vetado pela cadeia
        // before_send volta ao modelo para ele reescrever (o 1º veto ensina).
        pararQuando: () =>
          passadoAoHumano ||
          (preview?.kind === 'assisted' && preview.result.candidates.length > 0),
        ...(agentConfig !== null
          ? {
              model: agentConfig.model,
              llmOverride: {
                provider: agentConfig.provider,
                credentialId: agentConfig.credentialId,
              },
            }
          : {}),
      },
      { registry: deps.registry, log: runLog },
    );

    // Argumento inválido é recusado pelo SDK antes de execute limpar a pendência.
    // A última etapa com envio manda: uma tentativa válida posterior pode deixar
    // uma nova pendência; uma inválida (inclusive paralela) não revive a anterior.
    const ultimaEtapaDeEnvio = turn.result.steps.findLast((etapa) =>
      etapa.toolCalls.some((chamada) => chamada.toolName === 'send_message'));
    if (ultimaEtapaDeEnvio?.toolCalls.some((chamada) =>
      chamada.toolName === 'send_message' && 'invalid' in chamada && chamada.invalid)) {
      envioVetadoPorEstilo = null;
    }

    // SAÍDA TRUNCADA (finish_reason = 'length'): o modelo bateu no
    // teto de tokens de saída e o que produziu veio cortado. A detecção mora aqui,
    // no ponto que consome o resultado, porque o seam devolve o resultado INTEIRO
    // (ramo generateText e ramo de assinatura streamText — este último monta o
    // objeto à mão e só não cega se repassar o finishReason, ver run-model-call).
    //
    // NUNCA se manda parcial: texto fora de `send_message` não sai, e argumento de
    // tool cortado falha no schema (zod) e nem executa. Logo, truncamento só é
    // DANO quando nada despachou — aí vira correção limitada (UM retry, o mesmo
    // caminho do turno mudo) e, se a correção também falhar, FALHA TERMINAL
    // VISÍVEL. Nunca retry infinito, nunca silêncio mascarado como decisão.
    const saidaTruncada = turn.result.finishReason === 'length';
    if (saidaTruncada) {
      runLog.warn('output_truncated — resposta do modelo cortada no teto de tokens', {
        job_id: job?.id ?? null,
        enviadas_ate_aqui: outcomes.length,
        finish_reason: turn.result.finishReason,
      });
    }

    // F4-04: correlação dos dois sinais do MESMO turno — jailbreak ALTO + tentativa de
    // promessa fora de tabela (F4-01). Ambos estão determinados aqui (o jailbreak rodou na
    // abertura; as tentativas de envio já passaram pelo loop). Dispara escalação humana em
    // inbox_items (dedup por episódio). Advisório: o classifier sozinho nunca escala — o gate
    // determinístico é que confirma a promessa indevida. Feito antes do runError/veto para
    // não se perder num turno que falha o envio depois.
    if (!preview && jailbreakLevel === JAILBREAK_ESCALATION_LEVEL && outOfTablePromiseAttempted) {
      const created = await escalateJailbreakPromise(pool, {
        tenantId,
        leadId,
        level: jailbreakLevel,
      });
      if (created > 0) {
        runLog.warn(
          'jailbreak: escalação humana criada (flag alta + promessa fora de tabela no turno)',
          {
            jailbreak_level: jailbreakLevel,
          },
        );
      }
    }

    // ═══ (C01, -c01.8) TRAVA DE ESTILO SEM ETAPA PARA REESCREVER ═══
    //
    // O 1º veto de estilo ensina e espera a reescrita na etapa seguinte. Se ela não veio
    // (o veto caiu na última etapa, as consultas gastaram as etapas, o teto de tokens
    // cortou), a mensagem vetada sai agora, inteira, com as travas de estilo desarmadas
    // no turno — antes de o corte abaixo abrir caso, mandar a frase de espera e passar a
    // conversa a uma pessoa por uma questão de estilo (1ª revisão da -c01.8). Ela passa
    // pela cadeia inteira de novo: uma trava de CONTEÚDO ainda veta, e aí vale o caminho
    // dela. Preview fica de fora (não tem lead).
    // Só se NENHUMA mensagem saiu no turno, conferido agora, depois do laço: o SDK roda em
    // paralelo as chamadas de uma mesma etapa, e a curta pode ter saído enquanto a longa
    // era vetada (2ª revisão da -c01.8). Sem soltar, também não há passagem: o corte
    // abaixo só age sem resposta ao lead.
    if (
      !preview &&
      envioVetadoPorEstilo !== null &&
      !leadTemResposta &&
      corposEnviados.length === 0 &&
      runError === null &&
      !outcomes.some((o) => o.kind === 'failed') &&
      !passadoAoHumano &&
      !turnoDescartado &&
      turnoVaiFalarComOLead(liveJob())
    ) {
      const { trava, entrada } = envioVetadoPorEstilo;
      envioVetadoPorEstilo = null;
      for (const codigo of Object.keys(TRAVAS_DE_ESTILO)) vetosDeEstilo.set(codigo, MAX_VETOS_DE_ESTILO);
      // (C01, -c01.15) Sem passagem, a "consulte antes de enviar" é de conteúdo: continua armada.
      if (semPassagem) vetosDeEstilo.delete(CONSULTA_ANTES_DE_ENVIAR);
      runLog.info('trava de estilo sem etapa para reescrever: desarmada no turno, a mensagem sai sem ela', {
        trava,
      });
      await rawTools.send_message?.execute?.(entrada, {
        toolCallId: 'c01-estilo-sem-etapa',
        messages: [],
        context: undefined,
      });
    }

    // ═══ (C01, -c01.15, revisão) SEM PASSAGEM, O VETO DE CONTEÚDO SEM NOVA TENTATIVA NÃO CALA O TURNO ═══
    //
    // Antes do limite, a trava de conteúdo só ensina e espera a reescrita. Se o modelo
    // encerrou o turno ('stop') sem reescrever, ou se a solta da mensagem de estilo (acima)
    // foi vetada por uma delas, nada saiu e nenhum caso abriu: o lead ficava mudo. Sem
    // passagem, o fail-safe sem silêncio com o último texto vetado: caso com ele e a frase de
    // verificação. Só com veto de CONTEÚDO registrado e sem veto de pacing: o cap diário e o
    // de warm-up reagendam o job e a resposta sai depois (o caso seria falso e a frase viria
    // seguida da resposta). Com a passagem ligada, o de hoje. (O nome em `const` não
    // estreita `pacingCapVeto` para o reagendamento abaixo.)
    const semVetoDePacing = pacingCapVeto === null;
    if (
      semPassagem &&
      !preview &&
      ultimoVetoDeConteudo !== null &&
      semVetoDePacing &&
      !leadTemResposta &&
      corposEnviados.length === 0 &&
      runError === null &&
      !outcomes.some((o) => o.kind === 'failed') &&
      !passadoAoHumano &&
      !turnoDescartado &&
      turnoVaiFalarComOLead(liveJob())
    ) {
      await passarAoHumanoSemResposta({ motivo: 'veto_de_conteudo', ...ultimoVetoDeConteudo });
    }

    // ═══ (C01, rodada 8) O LAÇO FOI CORTADO POR NOSSO TETO ANTES DE QUALQUER MENSAGEM AO LEAD ═══
    //
    // O `token_budget` da versão para o laço ao fim da etapa em que o acumulado passa
    // do teto (`pararPorTetoDeTokens`) — e a primeira etapa pode passar dele só
    // consultando uma ferramenta (um contexto grande, uma busca na base). Até aqui o
    // corte não dizia nada ao turno: sem roteiro, o checkpoint era gravado e o worker
    // concluía o job com zero envios — o lead ficava mudo, sem retry nem
    // encaminhamento, e o job "ok" (achado 1 da sétima revisão adversarial; é o
    // sintoma da C54, cuja chamada de 66 mil tokens cairia neste corte). Agora o corte
    // volta em `turn.corte` e, se NENHUMA mensagem saiu ao lead neste job
    // (`leadTemResposta`: as desta execução e as recuperadas das anteriores que o canal
    // aceitou ou segura; até a rodada 2 da -c01.3 era `seq`, que conta também o envio
    // que falhou), o turno segue o mesmo
    // caminho do fail-safe de vocabulário interno: caso aberto para uma pessoa da
    // equipe, frase de espera pelo `send` exclusivo dela, passagem ao humano GRAVADA.
    // Com pelo menos um envio feito nada muda: o lead recebeu algo, o corte só encerra
    // o laço, como sempre, e fica no log. (-c01.3, item 1c) O fim pelo teto de etapas
    // ainda pedindo ferramenta e o fim pelo teto de saída também voltam em `turn.corte`
    // e passam por aqui; o prazo das chamadas aborta com exceção e o job re-tenta (na
    // última tentativa, o `catch` do turno faz a mesma passagem). Preview não tem lead;
    // turno de retaguarda não fala com ele; turno descartado (#1943) deixa a resposta
    // para o turno da mensagem nova; `runError` e o envio 'failed' já vão falhar o job, e
    // o retry roda o modelo de novo (na última tentativa, o `catch` passa à equipe). A
    // sequência está em `passarAoHumanoSemResposta`.
    if (
      !preview &&
      turn.corte !== null &&
      !leadTemResposta &&
      runError === null &&
      !outcomes.some((o) => o.kind === 'failed') &&
      !passadoAoHumano &&
      !turnoDescartado &&
      turnoVaiFalarComOLead(liveJob())
    ) {
      await passarAoHumanoSemResposta(turn.corte);
    }

    // (C01, -c01.34) Aceite do retorno da equipe: a conversa passa à pessoa só com o recibo do aviso
    // fixo enviado neste turno e, numa transação, com a mesma marca e tudo ainda valendo.
    if (passagemCombinada === 'caso_aberto' && marcaDoRetorno && casoDaPassagemAbertoEm && runError === null) {
      try {
        const r = await concluirPassagemCombinada(pool, escopoDoRetorno, marcaDoRetorno, liveJob().id, casoDaPassagemAbertoEm);
        if (r === 'atribuida') {
          passagemCombinada = 'concluida';
          passadoAoHumano = true;
          passouParaAEquipe = true;
          pararDigitando();
        }
        runLog.info('retorno da equipe: passagem combinada', { retorno_id: marcaDoRetorno.retorno_id, resultado: r });
      } catch (err) {
        noteRunError(err instanceof Error ? err : new Error(String(err)));
      }
    }
    if (runError !== null) {
      throw runError; // job falha → retry da fila; o ledger segura duplicata de envio
    }
    if (outcomes.some((o) => o.kind === 'failed')) {
      // ponytail: retry re-roda o run inteiro (LLM incluso); seq N re-encontra a
      // linha do ledger — 'accepted' pula, 'failed' rotaciona a key (F2-06).
      throw new Error('envio marcado como failed pelo CRM — run re-tentado pela fila');
    }

    // TURNO MUDO: o turno de resposta terminou sem mensagem ao cliente e sem
    // nenhuma razão para o silêncio (`turno-mudo.ts`). UMA correção, com a mesma
    // conversa e as mesmas ferramentas: o envio passa pela cadeia inteira, como
    // qualquer outro. O fechamento lê a fita das DUAS chamadas.
    let mensagensDoTurno: ModelMessage[] = turn.result.responseMessages;
    // Foi PEDIDA (e logo abaixo EXECUTADA) a correção limitada do turno mudo? O
    // valor é consumido DEPOIS dela, no desfecho terminal, junto com
    // `correcaoTruncou` (o sinal de FALHA da própria correção): correção que
    // terminou truncada (length) é defeito, mas silêncio DELIBERADO — que o
    // CORRECAO_DO_TURNO_MUDO autoriza o modelo a escolher — nunca abre caso.
    // Erro da chamada de correção propaga e o job falha na fila (retry /
    // dead-letter visível). As condições são as do próprio pedido
    // (turno-mudo.ts): razões legítimas de silêncio nem chegam a corrigir.
    let correcaoTruncou = false;
    const correcaoDoTurnoMudoPedida =
      !preview &&
      liveJob().kind === 'inbound_turn' &&
      turnoMudoPedeCorrecao({
        tentativasDeEnvio,
        enviadas: outcomes.length,
        turnoDescartado,
        passouParaAEquipe,
        capDeEnvio: capDeEnvioAtingido(),
      });
    if (correcaoDoTurnoMudoPedida) {
      runLog.warn('turno terminou sem mensagem ao cliente — pedindo UMA correção', {
        job_id: liveJob().id,
      });
      const pedidoDeCorrecao: ModelMessage = { role: 'user', content: CORRECAO_DO_TURNO_MUDO };
      const correcao = await runModelCall(
        pool,
        deps.llmCfg,
        {
          tenantId,
          leadId: leadId || null,
          jobId: job?.id,
          agentId: agentConfig?.agentId ?? null,
          purpose: 'agent_turn',
          system,
          messages: [...openingMessages, ...turn.result.responseMessages, pedidoDeCorrecao],
          tools,
          maxSteps: Math.min(maxSteps, 3),
          // (C01, junção da 1.86.0) O teto de saída do turno (AGENT_MAX_OUTPUT_TOKENS),
          // não o padrão de 4096 do autor para a chamada que não diz teto.
          ...(deps.knobs.maxOutputTokens !== undefined
            ? { maxOutputTokens: deps.knobs.maxOutputTokens }
            : {}),
          ...(agentConfig !== null
            ? {
                model: agentConfig.model,
                llmOverride: {
                  provider: agentConfig.provider,
                  credentialId: agentConfig.credentialId,
                },
              }
            : {}),
        },
        { registry: deps.registry, log: runLog },
      );
      // Sinal de FALHA da correção: terminou no teto de tokens. Silêncio com
      // finishReason normal (stop/tool-calls) é resposta escolhida, não defeito.
      correcaoTruncou = correcao.result.finishReason === 'length';
      mensagensDoTurno = [...mensagensDoTurno, pedidoDeCorrecao, ...correcao.result.responseMessages];
      if (runError !== null) throw runError;
      if (outcomes.some((o) => o.kind === 'failed')) {
        throw new Error('envio marcado como failed pelo CRM — run re-tentado pela fila');
      }
      runLog.info('correção do turno mudo concluída', { messages_sent: outcomes.length });
    }

    // FALHA TERMINAL VISÍVEL — só com sinal de FALHA, nunca por silêncio
    // deliberado (#2938): o CORRECAO_DO_TURNO_MUDO autoriza o modelo a responder
    // "nada a dizer", então silêncio que persiste com a correção NÃO é defeito.
    // Duas causas, um único bloco (um caso humano por turno, nunca duplicado):
    //  - saída TRUNCADA (finish_reason=length): o modelo cortou no teto de tokens;
    //  - a correção limitada do turno mudo (UMA, `correcaoDoTurnoMudoPedida`
    //    acima) TAMBÉM terminou truncada (`correcaoTruncou`) — sinal de falha.
    // As condições isentam toda razão LEGÍTIMA de silêncio — turno descartado
    // (obsoleto), passagem para a equipe (handoff do cliente), teto de pacing, e
    // `tentativasDeEnvio === 0` (o modelo nunca chegou a chamar `send_message`;
    // se chamou e levou veto, o veto é a razão e já ensinou o modelo). Os flags
    // são re-avaliados DEPOIS da correção: se nela nasceu handoff/teto/descarte,
    // aquilo é a razão e não há caso. O caso humano abre só com `casesEnabled`
    // ligado (mesma régua dos fail-safes clínico e de promessa; `openCase`
    // deduplica caso aberto) — a falha em si continua visível pelo log de erro.
    // O bloco não despacha nada (só registra e abre caso) — logo nunca duplica
    // mensagem; `caso.ok` gateia o move do funil — logo nunca duplica caso
    // humano. O retry continua limitado à UMA correção.
    const silencioSemRazaoLegitima =
      !preview &&
      // Só turno que RESPONDE ao cliente: retomada (followup) cortada não é "cliente sem resposta".
      eTurnoDeResposta(liveJob()) &&
      outcomes.length === 0 &&
      // (C01) "Nenhuma mensagem chegou ao lead" é a contagem, não a posição (`seq` conta
      // também o envio que falhou; ver `c01-recuperacao-conta-entregas-nao-posicao`).
      !leadTemResposta &&
      tentativasDeEnvio === 0 &&
      !turnoDescartado &&
      !passouParaAEquipe &&
      !capDeEnvioAtingido();
    if (silencioSemRazaoLegitima && (saidaTruncada || correcaoTruncou)) {
      const desfechoTerminal = saidaTruncada
        ? 'output_truncated_recovered_failed'
        : 'correction_truncated_failed';
      runLog.error(`${desfechoTerminal} — sem nenhuma mensagem entregue`, {
        job_id: job?.id ?? null,
        kind: liveJob().kind,
        finish_reason: turn.result.finishReason,
        correcao_limitada_rodou: correcaoDoTurnoMudoPedida,
        correcao_truncou: correcaoTruncou,
      });
      // Cases vêm desligados por padrão (`ai_agent_versions.cases_enabled`) — a
      // mesma régua dos fail-safes clínico e de promessa de caso. Com a feature
      // desligada a falha segue visível pelo log de erro acima; o caso para o
      // time (e o move do funil) só acontece com ela ligada e sem caso aberto.
      const haCasoAberto =
        agentConfig?.casesEnabled === true
          ? await hasOpenCaseForContact(pool, tenantId, input.conversationId)
          : false;
      if (agentConfig?.casesEnabled === true && !openedCaseThisTurn && !haCasoAberto) {
        try {
          const caso = await openCase(
            pool,
            { tenantId, conversationId: input.conversationId, agentId: agentConfig?.agentId ?? null },
            {
              title: saidaTruncada
                ? 'Resposta do agente truncada — nenhuma mensagem saiu'
                : 'A correção automática da IA também falhou — nenhuma mensagem saiu',
              summary:
                'O cliente ficou sem resposta neste turno: a IA não entregou mensagem nenhuma e a ' +
                'correção automática não recuperou. Atendente precisa retomar a conversa e responder o cliente.',
              blocker: saidaTruncada
                ? 'A resposta da IA veio cortada no limite de tamanho, e mensagem cortada não é enviada ao cliente.'
                : 'O turno terminou sem mensagem para o cliente e a correção automática da IA também veio ' +
                  'cortada no limite de tamanho.',
              kind: 'problema',
              source: 'guardrail_autofallback',
              contextSnapshot: buildCaseContextSnapshot(),
            },
          );
          if (caso.ok) {
            openedCaseThisTurn = true;
            moverParaHandoffBestEffort(desfechoTerminal);
          } else {
            // Caso não abriu (já existe um aberto) — a falha fica visível pelo log
            // de erro acima; nada de retry extra aqui.
            runLog.error(`${desfechoTerminal} — caso humano não abriu (já existe)`, {
              job_id: job?.id ?? null,
              code: caso.error.code,
            });
          }
        } catch (err) {
          // Best-effort: erro do banco não pode mascarar a causa original.
          runLog.error(`${desfechoTerminal} — openCase lançou`, {
            job_id: job?.id ?? null,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
          });
        }
      }
    }

    // ROTEIRO: a pergunta pendente é compromisso. Se o modelo não a fez, o motor
    // a manda — pela MESMA cadeia de guardrails, dentro do teto de envios. Roda
    // mesmo com o teto cheio: registrar que o MODELO fez a pergunta é o que a
    // torna "a pergunta atual" no turno seguinte.
    if (roteiro !== null) {
      await garantirPerguntaDoRoteiro(
        { pool, log: runLog },
        {
          organizationId: tenantId,
          roteiro,
          corposEnviados,
          enviar: async (texto) => {
            // #1943: turno descartado como obsoleto → a pergunta do roteiro NÃO
            // sai (segue pendente para o turno seguinte). Também vigia o teto
            // de mensagens físicas do turno (F2-15b).
            if (!perguntaDoRoteiroPodeSair({ turnoDescartado: turnoDescartado || passadoAoHumano, seq, maxSendsPerTurn })) return false;
            const chain = await cadeiaDeEnvio(() =>
              runBeforeSend({
                pool,
                log: runLog,
                agentOperation,
                tenantId,
                leadId,
                jobId: liveJob().id,
                channelSessionId: input.channelSessionId,
                body: texto,
                optedOutThisTurn,
                // Sai no MESMO turno da resposta: sem isto, às 3h com a janela de
                // resposta aberta, o agente responde e a pergunta do roteiro é vetada.
                resposta: eTurnoDeResposta(liveJob()),
                crmDailyLimit: null,
                // A pergunta repete por design (foi feita e não respondida); o
                // anti-blast vetaria justamente o que esta trava garante. Mesmo
                // motivo do aviso de escalação.
                enforceSpinning: false,
                now: clock(),
                sleep: deps.sleep,
                lgpd,
                ...(deps.knobs.disclosureMode !== undefined
                  ? { disclosureMode: deps.knobs.disclosureMode }
                  : {}),
                send: (finalBody: string) => {
                  pararDigitando(); // a mensagem sai agora; renovar depois dela mentiria
                  return enviarPeloCanal({
                    tenantId,
                    leadId,
                    jobId: liveJob().id,
                    jobClaim: claimOfJob(liveJob()),
                    agentOperation,
                    conversationId: input.conversationId,
                    body: finalBody,
                  });
                },
              }),
            );
            return chain.status !== 'vetoed' && (chain.outcome.kind === 'sent' || chain.outcome.kind === 'already_sent');
          },
        },
      );
    }

    // F3-10: poda os tool results antigos da fita do run ANTES de reenviá-los no fechamento
    // (é onde a fita inteira é re-serializada num prompt) — o conteúdo durável já foi para
    // lead_notes pelo flush (F3-07), então o stub não perde nada recuperável. Opera SÓ no
    // sufixo por-lead, nunca no prefixo estável (regra de cache 15).
    // No SDK atual, response.messages contém só a ÚLTIMA etapa. O fechamento
    // precisa da fita inteira, incluindo as ações concluídas em etapas anteriores.
    // O fechamento vai SEM `tools`: as partes de ferramenta viram texto (a Anthropic recusa
    // tool_use/tool_result sem tools), com teto por resultado no knob do pruning.
    const responseMessages = toolPartsAsText(
      deps.knobs.prune !== undefined
        ? pruneToolResults(mensagensDoTurno, deps.knobs.prune)
        : mensagensDoTurno,
      deps.knobs.prune?.minResultTokens,
    );

    // Fechamento imposto pelo runtime: 2ª chamada, mesma conversa, só o checkpoint.
    //
    // Também sob o handoff (o do turno inteiro, em `runAgentTurn`): o teto pode
    // ser cruzado ENTRE as duas chamadas — a primeira é que gasta o grosso do
    // turno. Aqui o lead já recebeu resposta, mas a conversa ficaria sem
    // checkpoint e sem dono, e o próximo inbound cairia no mesmo bloqueio, agora
    // sem nada tendo mudado no meio.
    // Prévia sem candidato e sem impedimento: quem opera precisa saber que o agente não propôs nada.
    const avisarSemCandidato = (p: NonNullable<typeof preview>): void => {
      if (p.result.candidates.length === 0 && p.result.impediments.length === 0)
        p.result.impediments.push({
          code: 'no_candidate',
          message: 'O agente não propôs uma resposta. Revise o cenário ou a configuração.',
        });
    };
    // ⚠️ RASCUNHO (modo assistido) não fecha o turno com checkpoint. O checkpoint
    // da prévia não é gravado (a prévia retorna antes do `insertCheckpoint`, logo
    // abaixo) e o `reply-drafts.ts` não o lê — só a prévia de TESTE (sandbox) o
    // mostra na tela. Mesmo assim, a chamada de fechamento segurava a entrega do
    // rascunho: medido em produção (gpt-6-luna, 2026-09-24), resposta pronta às
    // 12:32:40 e rascunho entregue às 12:32:56 — 16 dos 28 s que o operador
    // esperava depois de clicar em "Sugerir resposta".
    if (preview?.kind === 'assisted') {
      avisarSemCandidato(preview);
      return;
    }
    // A prévia propõe escritas: não pode tratá-las como reservas executadas.
    let agendaAtual = '';
    if (!preview) {
      try {
        agendaAtual = await agendaNoFechamento({
          db: pool,
          organizationId: tenantId,
          contactId: leadId,
          agora: clock(),
          blocoDaAbertura: compromissosBlock,
          mensagens: mensagensDoTurno,
        });
      } catch (err) {
        // A resposta já saiu: falhar o job por esta leitura repetiria o turno.
        // Falha de leitura não equivale a agenda vazia nem a ação desfeita.
        runLog.warn('agenda não pôde ser relida no fechamento', {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
        });
        agendaAtual = 'A agenda não pôde ser relida depois das ações deste turno. Isso não prova ausência de reserva nem desfaz uma ação concluída. Registre somente o que os resultados das ferramentas comprovaram.';
      }
    }
    // (C01) Fechamento recusado: uma correção (`correcaoDoFechamento`, do autor, 1.86)
    // e, se ela também falhar depois de resposta ao lead, o checkpoint mínimo — o
    // turno não volta à fila para mandar outra mensagem. Sem resposta ao lead (e na
    // prévia), o erro da correção sobe como antes. Ver `conteudoDoFechamento`.
    const fechamento = await conteudoDoFechamento({
      fechar: async (correcao) => {
        const chamada = await runModelCall(
          pool,
          deps.llmCfg,
          {
            tenantId,
            leadId: leadId || null,
            jobId: job?.id,
            purpose: 'checkpoint',
            // (C01, junção da 1.86.0) O fechamento usa o teto de saída do turno
            // (AGENT_MAX_OUTPUT_TOKENS, padrão 8.000), não o padrão de 4096 do autor.
            ...(deps.knobs.maxOutputTokens !== undefined
              ? { maxOutputTokens: deps.knobs.maxOutputTokens }
              : {}),
            ...(agentConfig !== null
              ? {
                  model: agentConfig.model,
                  llmOverride: {
                    provider: agentConfig.provider,
                    credentialId: agentConfig.credentialId,
                  },
                }
              : {}),
            system,
            messages: [
              // prune: o checkpoint reusa a abertura só como texto — a mídia nativa (cara) já
              // fez seu trabalho na 1ª chamada e não precisa ir de novo.
              ...openingTextOnly,
              ...responseMessages,
              ...(agendaAtual ? [{ role: 'user' as const, content: agendaAtual }] : []),
              { role: 'user', content: CHECKPOINT_INSTRUCTION },
              ...correcao,
            ],
          },
          { registry: deps.registry, log: runLog },
        );
        return {
          chamada,
          texto: chamada.result.text.replace(
            /https:\/\/meet\.google\.com\/[a-zA-Z0-9-]+/g,
            '[link da reunião disponível na Agenda]',
          ),
        };
      },
      leadTemResposta: !preview && leadTemResposta,
      anterior: () => latestCheckpoint(pool, tenantId, leadId),
      log: runLog,
    });
    const closing = fechamento.chamada;
    const content = fechamento.content;
    if (fechamento.minimo) {
      runLog.warn(
        'fechamento do turno sem JSON de checkpoint duas vezes, depois de resposta ao lead — checkpoint mínimo gravado, turno não refeito',
      );
    }

    if (preview) {
      preview.result.checkpoint = content;
      avisarSemCandidato(preview);
      return;
    }

    // Wave 3 (2.4): o checkpoint anterior é lido ANTES de gravar o novo — a
    // timeline recebe o DIFF, nunca o snapshot. Emitir a cada turno encheria a
    // tela com "a IA pensou" e enterraria a única linha que muda o que alguém
    // faria a seguir.
    const checkpointAnterior = await latestCheckpoint(pool, tenantId, leadId);
    await insertCheckpoint(pool, { tenantId, leadId, jobId: liveJob().id, content });

    // (C01) Checkpoint mínimo: a resposta ao lead saiu e o registro do turno não. O
    // aviso abre SEMPRE, com o Operador ligado ou não: desligado, ninguém apura a
    // promessa sintética (`PROMESSA_DO_FECHAMENTO_FALHO`); ligado, qualquer
    // ferramenta que ele chame, até uma consulta, conta como dono na apuração e
    // dispensaria o aviso. O texto não afirma o que ninguém verificou: o Conversador
    // pode ter agendado o retorno antes de responder. Gravado antes do Operador, é o
    // aviso aberto da conversa: o do catch do enfileiramento e o do Operador, mesmo
    // kind e mesma ref, não duplicam (`kind_e_ref`).
    if (fechamento.minimo) {
      try {
        await insertInboxItem(
          pool,
          tenantId,
          {
            kind: 'promise_unfulfilled',
            severity: 'warn',
            title: 'O registro de um atendimento falhou depois da resposta ao cliente',
            body:
              'A resposta ao cliente saiu, mas o registro do turno falhou. Confira na conversa ' +
              'se ela prometeu retorno, horário ou verificação e se já existe retorno agendado ' +
              'antes de agir.',
            refKind: 'conversation',
            refId: input.conversationId,
          },
          'kind_e_ref',
        );
      } catch (erroDoAviso) {
        runLog.error('aviso do fechamento sem checkpoint não foi gravado', {
          error: (erroDoAviso instanceof Error
            ? erroDoAviso.message
            : String(erroDoAviso)
          ).slice(0, 120),
        });
      }
    }

    // ── O TURNO DO OPERADOR (spec 16 §3.2) ─────────────────────────────────────
    //
    // Enfileirado AQUI, pelo RUNTIME, logo depois de o checkpoint existir — nunca
    // por decisão do modelo. Um Conversador que "chama" o Operador devolveria o
    // problema inteiro: voltaria a depender de o modelo lembrar, e o turno em que
    // ele não achasse necessário seria um lead parado no funil, em silêncio.
    //
    // Depois do checkpoint porque a declaração É o insumo do Operador; enfileirar
    // antes criaria uma corrida em que ele leria o checkpoint do turno ANTERIOR e
    // agiria sobre um turno que não é o seu.
    //
    // Fire-and-forget: falha ao enfileirar NÃO derruba um turno que já respondeu
    // ao cliente. O `sourceEventId` é o job do Conversador, então o retry da fila
    // não gera um segundo Operador para o mesmo turno.
    const disparo = decidirSeEnfileiraOperador({
      temAgentePublicado: agentConfig !== null,
      papelLigado: agentConfig?.operatorEnabled ?? false,
    });
    if (!disparo.enfileira) {
      runLog.info('turno do operador não enfileirado', { porque: disparo.porque });
    } else {
      try {
        const { deduped } = await enqueueJob(pool, tenantId, {
          kind: 'operator_turn',
          leadId,
          sourceEventId: liveJob().id,
          payload: {
            conversation_id: input.conversationId,
            origin_job_id: liveJob().id,
            agent_id: agentConfig?.agentId ?? null,
          },
        });
        runLog.info('turno do operador enfileirado', { deduped });
      } catch (err) {
        runLog.error('turno do operador NÃO foi enfileirado (o turno segue)', {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
        });
        // O CATCH TINHA A DOUTRINA CERTA E A CONCLUSÃO ERRADA.
        //
        // "O aviso não pode derrubar o turno que já respondeu ao cliente" está certo.
        // "Então basta um log" não: o enfileiramento é o ÚNICO mecanismo que garante o
        // disparo do papel, e falhar aqui significa que a promessa que o Conversador
        // acabou de fazer não terá dono e ninguém vai saber.
        //
        // É a mesma lição que este arquivo já aplicou no catch das capacidades MCP,
        // onde o comentário diz que a versão anterior "dizia 'o humano vê o log'. Não
        // vê." Lição aplicada numa ocorrência e não na irmã.
        //
        // Só quando HÁ promessa: sem ela o Operador teria decidido "nada a fazer", e
        // item sem ação é ruído — ruído ensina a ignorar a Central.
        const promessas = promessasEmAberto(content.declaracao ?? null);
        if (promessas.length > 0) {
          try {
            await insertInboxItem(
              pool,
              tenantId,
              {
                kind: 'promise_unfulfilled',
                severity: 'warn',
                title: 'Um retorno prometido a um cliente ficou sem dono',
                body:
                  'O assistente prometeu algo a esta pessoa nesta conversa e o passo que registra ' +
                  'o cumprimento não chegou a ser agendado. Abra a conversa, veja o que foi ' +
                  'combinado e cumpra você mesmo.',
                refKind: 'conversation',
                refId: input.conversationId,
              },
              'kind_e_ref',
            );
          } catch (erroDoAviso) {
            runLog.error('aviso de promessa sem dono não foi gravado', {
              error: (erroDoAviso instanceof Error
                ? erroDoAviso.message
                : String(erroDoAviso)
              ).slice(0, 120),
            });
          }
        }
      }
    }

    const mudanca = diffCheckpoint(
      checkpointAnterior
        ? {
            commitments: (checkpointAnterior.commitments ?? []) as string[],
            objections: (checkpointAnterior.objections ?? []) as string[],
            next_action: checkpointAnterior.next_action ?? null,
            rolling_summary: checkpointAnterior.rolling_summary ?? null,
          }
        : null,
      content,
    );

    // (C01) O checkpoint mínimo não é o que a IA pensou: nada a mostrar na timeline.
    if (mudanca.emit && !fechamento.minimo) {
      try {
        const r = await emitAgentActivityForContact({
          pool,
          organizationId: tenantId,
          contactId: leadId,
          type: 'ai_turn',
          sourceModule: 'agent',
          sourceId: liveJob().id,
          // O lastro é a chamada de modelo que PRODUZIU este checkpoint
          // (llm_calls.id). Sem ele a linha entraria como 'system' e perderia a
          // autoria justamente no evento mais "de IA" que existe.
          ...(closing.callId ? { evidence: { llm_call_ids: [closing.callId] } } : {}),
          ...(agentConfig?.agentId ? { agentId: agentConfig.agentId } : {}),
          reason: mudanca.reason,
          payload: {
            added_commitments: mudanca.addedCommitments,
            added_objections: mudanca.addedObjections,
            next_action_changed: mudanca.nextActionChanged,
          },
        });
        if (!r.routed) {
          runLog.info('checkpoint sem negócio para pendurar: registrado no event_log', {
            reason: r.reason,
          });
        }
      } catch (err) {
        // A timeline do turno não pode derrubar o turno.
        runLog.error('falha ao registrar atividade de checkpoint (segue)', {
          error: err instanceof Error ? err.name : 'unknown',
        });
      }
    }

    // ── A NOTA DO NEGÓCIO ──────────────────────────────────────────────────────
    //
    // O turno acabou de mexer em TUDO que a fórmula lê: compromissos e objeções
    // (o checkpoint acima) e a qualificação BANT (`lead_state`, escrita pelo
    // update_lead_state do modelo). Recalcular aqui é recalcular no instante em
    // que os sinais mudaram — não há evento melhor.
    //
    // ⚠️ POR QUE ISTO EXISTE: `recalculaScoreDoLead` estava escrita, testada e
    // com constraint no banco exigindo o `reason` — e SEM UM ÚNICO CHAMADOR no
    // repositório inteiro. Nenhuma nota jamais foi calculada. O modo de falha era
    // mudo: o card simplesmente não mostrava número, e "não tem nota ainda" é
    // indistinguível de "ninguém nunca calcula".
    //
    // Fora do `if (mudanca.emit)` DE PROPÓSITO: o BANT muda em turnos que não
    // mexem no checkpoint, e esses turnos também mudam a nota. Amarrar o cálculo
    // à emissão da atividade faria a nota envelhecer em silêncio — o mesmo
    // defeito, um andar acima.
    //
    // Falha aqui não derruba o turno: nota é derivado, e o próximo turno
    // recalcula. O que não pode é o cliente ficar sem resposta por causa dela.
    try {
      const alvo = await resolveActiveLeadForContact(
        (
          await pool.query<LeadCandidate>(
            `select l.id, l.organization_id, l.pipeline_id, l.status,
                  l.last_activity_at, l.created_at
             from crm_leads l
            where l.organization_id = $1 and l.contact_id = $2`,
            [tenantId, leadId],
          )
        ).rows,
      );
      if (alvo.routed) {
        const r = await recalculaScoreDoLead(pool, tenantId, alvo.leadId);
        runLog.info('score do negócio recalculado', {
          lead_id: alvo.leadId,
          gravou: r.gravou,
          ...(r.motivo !== undefined ? { motivo: r.motivo } : {}),
        });
      }
    } catch (err) {
      runLog.error('falha ao recalcular score (segue)', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    }

    // F3-11: divergência classificador×modelo. O classificador sugeriu um estágio; se o
    // modelo confirmou (via update_lead_state — a máquina F2-10) um estágio DIFERENTE, o
    // desacordo vira candidato ao golden set (linha em `golden_candidates` — mesma tabela
    // da F3-09, migration 0428). Sem sugestão, sem confirmação, ou concordância ⇒ nenhuma
    // linha (zero divergência).
    if (
      deps.knobs.goldenCandidates === true &&
      stageSuggestion !== null &&
      confirmedStage !== null &&
      stageSuggestion !== confirmedStage
    ) {
      await recordStageDivergenceCandidate(
        pool,
        {
          tenantId,
          leadId,
          jobId: liveJob().id,
          divergence: { suggested: stageSuggestion, confirmed: confirmedStage },
        },
        runLog,
      );
    }

    const blocked = outcomes.find((o) => o.kind === 'blocked');
    if (blocked !== undefined) {
      // veto permanente (regra dura nº 2): cancela o job e cacheia o opt-out —
      // depois do checkpoint (o artefato do turno fica registrado mesmo em veto).
      await applySendOutcome(
        pool,
        blocked,
        {
          jobId: liveJob().id,
          workerId: ctx.workerId,
          tenantId,
          leadId,
          jobClaim: claimOfJob(liveJob()),
        },
        { queuedRetryDelayMs: deps.knobs.queuedRetryDelayMs },
      );
      throw new JobSettledError(
        'turno encerrado com veto do sink (is_blocked) — job cancelado em definitivo, checkpoint gravado',
      );
    }

    // Cap de warm-up/diário vetou toda tentativa de envio deste turno e nada saiu: sem
    // isto, o job terminava 'ok' com `messages_sent: 0` e o lead ficava sem resposta até
    // escrever de novo por conta própria (ou nunca) — medido em produção, 2026-08-29
    // (número no dia 0 de warm-up, cap batido pelo volume da própria conversa de teste).
    // Mesmo contrato da janela anti-ban (linha ~1233): adia sem gastar `attempts`, o job
    // volta a 'pending' na hora certa e o mesmo turno roda de novo, com o mesmo contexto.
    if (pacingCapVeto !== null && outcomes.length === 0) {
      // Capturado num `const`: `pacingCapVeto` é reatribuído numa closure em outro ponto do
      // turno, e o TS reabre a união (perde o `!== null`) depois de qualquer chamada — o
      // valor JÁ CHECADO não muda, só a inferência precisa de um nome que não reatribui.
      const veto = pacingCapVeto;
      await rescheduleJob(pool, liveJob().id, ctx.workerId, {
        acquiredAt: claimOfJob(liveJob())?.acquired_at,
        delayMs: Math.max(veto.nextAllowedAt.getTime() - clock().getTime(), 1_000),
        reason: `cap de envio (${veto.code}) atingido — turno adiado para a próxima abertura`,
      });
      runLog.info('turno adiado — cap de envio atingido antes de qualquer mensagem sair', {
        code: veto.code,
        proxima_abertura: veto.nextAllowedAt.toISOString(),
      });
      // O reagendamento acima trata toda mensagem represada igual — um lead relatando
      // risco de segurança (freio, fumaça, bateria esquentando) esperaria a mesma janela
      // que um "bom dia" qualquer, às vezes horas (medido num tenant de produção:
      // 20h+ represado num relato de bateria superaquecendo). Sem furar o cap de
      // warm-up/diário em si (proteção anti-banimento — mexer nisso é decisão de
      // produto, não deste guardrail), abre um alerta CRÍTICO na Central agora, pra um
      // humano poder responder manualmente pelo próprio WhatsApp enquanto o número
      // aquece. Dedupe por (kind, ref) — não reabre um já aberto pra esta conversa.
      //
      // A REGRA continua decidindo (#2232): ela decide; onde não, o Jev só OPINA (R3),
      // nasce em observação e, com "Avisar a equipe", abre o MESMO alerta
      // `kind='handoff'`, sem a frase do cliente (#1747).
      if (inboundsPendentes.some((texto) => detectUrgencySignal(texto))) {
        await insertInboxItem(
          pool,
          tenantId,
          {
            kind: 'handoff',
            severity: 'critical',
            title: 'Lead com sinal de urgência represado pelo cap de envio do número',
            body:
              `Mensagem do lead parece relatar risco/urgência, mas o número está em ` +
              `warm-up/bateu o cap diário (${veto.code}) — a resposta automática só sai em ` +
              `${veto.nextAllowedAt.toISOString()}. Considere responder manualmente pelo ` +
              `WhatsApp enquanto o número aquece.`,
            refKind: 'conversation',
            refId: input.conversationId,
          },
          'kind_e_ref',
        ).catch((err) => {
          runLog.warn('alerta de urgência represada por warmup_cap falhou (best-effort)', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      } else if (!preview) {
        const mensagemRepresada = inboundsPendentes[inboundsPendentes.length - 1] ?? '';
        const urgencia = await perguntarUrgenciaAoJev(
          pool,
          {
            organizationId: tenantId,
            conversationId: input.conversationId || null,
            messageId: input.inboundMessageId ?? null,
            contactId: leadId || null,
            jobId: liveJob().id,
            mensagem: mensagemRepresada,
          },
          deps.jev,
        );
        if (urgencia !== null) {
          await registrarUrgenciaDoJev(pool, {
            organizationId: tenantId,
            contactId: leadId || null,
            conversationId: input.conversationId || null,
            messageId: input.inboundMessageId ?? null,
            jobId: liveJob().id,
            urgencia,
          });
          if (urgencia.percebeu && urgencia.estado === 'decidindo') {
            await insertInboxItem(
              pool,
              tenantId,
              {
                kind: 'handoff',
                severity: 'critical',
                title: 'Lead com risco percebido pelo modelo de decisão represado pelo cap de envio',
                body:
                  `A regra de urgência de hoje não reconheceu o risco, mas o modelo de decisão ` +
                  `percebeu, numa mensagem represada, risco à segurança ou à saúde ` +
                  `(origem: percebido pelo modelo de decisão, visível só para a equipe). O ` +
                  `número está em warm-up/bateu o cap diário (${veto.code}) — a resposta ` +
                  `automática só sai em ${veto.nextAllowedAt.toISOString()}. Considere ` +
                  `responder manualmente pelo WhatsApp enquanto o número aquece.`,
                refKind: 'conversation',
                refId: input.conversationId,
              },
              'kind_e_ref',
            ).catch((err) => {
              runLog.warn('alerta de urgência percebida pelo modelo represada falhou (best-effort)', {
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }
        }
      }
      throw new JobSettledError(
        'cap de envio atingido — job reagendado para a próxima abertura, sem mensagem enviada',
      );
    }

    // (C01, -c01.39) Pedido 8: preço e link aceitos e a chave da organização ligada →
    // fila da equipe, sem dono e sem aviso ao lead. Depois da última bolha e do checkpoint.
    if (linkDaOfertaAceito && precoAceito && !passadoAoHumano && !passouParaAEquipe && (await lerPassagemAposPreco(pool, tenantId))) {
      try {
        // Uma passagem só: a conversa que já foi para a equipe por outro caminho não passa de novo.
        if (await isLeadInHandoff(pool, tenantId, leadId)) {
          runLog.info('pedido 8: conversa já com a equipe, sem nova passagem', { kind: liveJob().kind });
        } else {
          const briefing = montarBriefingDaPassagem({
            checkpoint: await latestCheckpoint(pool, tenantId, leadId),
            motivo: { codigo: 'critical_stage' },
          });
          await performHumanHandoff(
            pool,
            { tenantId, leadId, conversationId: input.conversationId },
            {
              reason: 'critical_stage',
              conversationSummary: briefing.body,
              passagem: { origem: 'runtime_nativo', motivoCodigo: 'critical_stage', briefing },
              log: runLog,
            },
          );
          passadoAoHumano = true;
          runLog.info('passagem à equipe depois do preço com link (pedido 8)', { kind: liveJob().kind });
        }
      } catch (err) {
        // A resposta já saiu: refazer o turno não refaz a passagem (o preço volta `already_sent`).
        runLog.error('passagem depois do preço falhou', {
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
      }
    }

    if (!preview && liveJob().kind === 'inbound_turn' && propostaDeContinuacaoC01 &&
        !passadoAoHumano && !turnoDescartado && !followupAgendadoNesteTurno) {
      const claim = claimOfJob(liveJob());
      if (claim && input.conversationId) {
        try {
          const candidatura = await gravarCandidaturaContinuacaoC01(pool, configDeContinuacaoC01, {
            organizationId: tenantId, contactId: leadId, conversationId: input.conversationId,
            jobId: liveJob().id, workerId: ctx.workerId, acquiredAt: claim.acquired_at,
          }, propostaDeContinuacaoC01, clock());
          runLog.info('candidatura de continuação C01 conferida', candidatura);
        } catch (err) {
          // Uma falha opcional não repete a resposta nem compra outro turno de IA.
          runLog.warn('candidatura de continuação C01 não gravada', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    runLog.info('turno do agente concluído', {
      kind: liveJob().kind,
      messages_sent: outcomes.length,
      model: turn.model,
    });
  } catch (err) {
    // ═══ (C01, -c01.3, item 1c-i) A ÚLTIMA TENTATIVA FALHOU SEM NENHUMA MENSAGEM AO LEAD ═══
    //
    // Um erro aqui volta à fila e o job re-tenta; na ÚLTIMA tentativa ele vai a 'dead'
    // (alerta `job_dead` na Central) e, se nada tinha saído, o lead fica mudo — o
    // desfecho possível da C41 (requisições penduradas comendo as tentativas). Antes de o
    // erro subir, o mesmo fail-safe do corte: caso, frase de espera, passagem gravada. O
    // erro sobe do mesmo jeito: o job morre com o alerta e o motivo em `last_error`.
    // `falhaEsgotaAsTentativas` espelha a disposição do worker (o que não gasta
    // tentativa, o que cancela, o que já foi resolvido, o teto de orçamento). (Rodada 2)
    // A falha da compactação na última tentativa também chega aqui (ver
    // `adiarFalhaDaUltimaTentativa`); e "nada tinha saído" é `leadTemResposta`, não `seq`:
    // o envio que o canal devolveu 'failed' ou 'unavailable' não é resposta.
    if (
      !preview &&
      !leadTemResposta &&
      !passadoAoHumano &&
      !turnoDescartado &&
      turnoVaiFalarComOLead(liveJob()) &&
      falhaEsgotaAsTentativas(liveJob(), err)
    ) {
      try {
        await passarAoHumanoSemResposta({
          motivo: 'falha_na_ultima_tentativa',
          erro: (err instanceof Error ? err.message : String(err)).slice(0, 200),
          tentativa: liveJob().attempts,
          tentativas: liveJob().max_attempts,
        });
      } catch (erroDoFailSafe) {
        // O erro ORIGINAL é o que sobe: é ele que explica o job morto.
        runLog.error('fail-safe da última tentativa falhou — o job morre com o erro original', {
          error: (erroDoFailSafe instanceof Error ? erroDoFailSafe.message : String(erroDoFailSafe)).slice(0, 200),
        });
      }
    }
    throw err;
  } finally {
    // Turno que terminou sem enviar (veto, handoff, erro) também para de renovar.
    pararDigitando();
    await mcpCleanup?.();
  }
}

export async function runAgentPreview(
  deps: InboundTurnDeps,
  pool: pg.Pool,
  preview: TurnPreview,
): Promise<void> {
  await executarTurnoDoAgente(
    deps,
    null,
    pool,
    { workerId: '' },
    {
      channelSessionId: preview.channelId ?? '',
      conversationId: preview.context.context.conversation_id ?? '',
      buildOpening: ({
        previous,
        leadState,
        context,
        notesIndexBlock,
        projeta,
        entregues,
        compromissosBlock,
      }) =>
        buildOpeningMessage(
          previous,
          leadState,
          context,
          notesIndexBlock,
          projeta,
          entregues,
          compromissosBlock,
        ),
    },
    preview,
  );
}

/**
 * Handler de `inbound_turn` para o registry do daemon (main.ts): o lead mandou uma
 * mensagem. Ids de envio vêm do payload do drain (fonte confiável — F2-05); a
 * abertura é o ritual padrão, sem bloco temporal.
 */
export function createInboundTurnHandler(deps: InboundTurnDeps) {
  return async (job: JobRow, pool: pg.Pool, ctx: { workerId: string }): Promise<void> => {
    const payload = inboundTurnPayloadSchema.parse(job.payload);
    if (!job.contact_id) throw new Error('reply_without_contact');
    // AS TRAVAS VÊM ANTES DE ESCOLHER O AGENTE, e é aqui que elas precisam estar.
    //
    // Escolher o agente pergunta à IA de sempre e, com a tarefa do roteador do
    // Jev rodando, manda a mensagem ao Jev — um fornecedor nos EUA, com aceite
    // próprio — e grava a observação. Com as travas depois, a conversa que
    // nenhum agente vai atender (lead em handoff, `force_human`, bot
    // silenciado, dono humano, número fora da lista de teste no pré-go-live)
    // saía mesmo assim: o drain só barra a conversa não elegível quando NÃO há
    // agente assistido (`canAssist`, drain.ts), e o operador que limitou a IA a
    // números de teste via a mensagem de cliente real ir para fora.
    //
    // O ASSISTIDO também passa por aqui: o drain desliga o gate quando a org
    // tem agente assistido publicado no canal — de propósito, o rascunho é o
    // produto do modo assistido e barrar no drain o mataria —, e o ramo
    // assistido abaixo devolve ANTES de `runAgentTurn`, onde moram as mesmas
    // duas guardas. Sem elas aqui, conversa com dono humano recebia rascunho.
    //
    // ponytail: o caminho automático refaz as duas em `runAgentTurn` (que
    // também serve follow-up e caso) — duas consultas a mais por turno, contra
    // a IA de sempre e o Jev que elas poupam numa conversa calada.
    if (await isLeadInHandoff(pool, job.organization_id, job.contact_id)) {
      deps.log.info('turno pulado — lead em handoff humano (bot silenciado)', {
        job_id: job.id,
        conversation_id: payload.conversation_id,
      });
      return;
    }
    try {
      const elegib = await decidirElegibilidadeDaConversa(pool, {
        organizationId: job.organization_id,
        conversationId: payload.conversation_id,
        agora: deps.clock?.() ?? new Date(),
        ttlMs: deps.knobs.allowlistTtlMs ?? ALLOWLIST_TTL_MS_PADRAO,
      });
      if (elegib !== null && !elegib.permite) {
        deps.log.info('turno pulado — conversa não elegível para IA', {
          job_id: job.id,
          conversation_id: payload.conversation_id,
          motivo: elegib.motivo,
        });
        return;
      }
    } catch (err) {
      // Degrada ABERTO, igual ao gêmeo de `runAgentTurn`: falha da consulta
      // não pode calar um agente cuja conversa está liberada. Quem barra de
      // verdade — handoff — já rodou acima e falha fechado.
      deps.log.warn('checagem de elegibilidade falhou — seguindo', {
        job_id: job.id,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
      });
    }
    // (C01, -c01.6) A reconsulta do gancho antes do turno não tem mensagem nova do
    // cliente: só roda com o gancho ligado e no agente automático, e o roteador
    // não classifica nada nela (`inbound: false`: nem classificador nem Jev).
    const reconsulta = eReconsultaDoGancho(job.payload);
    if (reconsulta && deps.knobs.ganchoAntesDoTurno === undefined) {
      deps.log.info('turno pulado — reconsulta do gancho com o gancho desligado', {
        job_id: job.id,
        conversation_id: payload.conversation_id,
      });
      return;
    }
    const resolvedAgent = await resolveConversationTurn(pool, deps.llmCfg, {
      tenantId: job.organization_id,
      leadId: job.contact_id,
      jobId: job.id,
      conversationId: payload.conversation_id,
      channelSessionId: payload.channel_session_id,
      inbound: !reconsulta,
    }, { log: deps.log, jev: deps.jev });
    const operationAgent = resolvedAgent.config;
    if (reconsulta && operationAgent?.operationMode === 'assisted') {
      deps.log.info('turno pulado — reconsulta do gancho com o agente no modo assistido', {
        job_id: job.id,
        conversation_id: payload.conversation_id,
      });
      return;
    }
    if (operationAgent?.operationMode === 'assisted') {
      // As travas do assistido (handoff e elegibilidade) já rodaram acima, antes
      // de escolher o agente.
      // #1648 — AS DETERMINÍSTICAS ANTES DO RASCUNHO. Este ramo devolvia
      // antes das detecções de STOP/opt-out e de pedido de humano: o contato
      // escrevia "SAIR" e nada era registrado, os follow-ups agendados seguiam
      // vivos e "quero falar com uma pessoa" virava só um rascunho — risco de
      // LGPD, porque o pedido de parar ficava dependendo de uma aprovação que
      // podia nunca vir. `true` = turno silenciado (aviso enviado, silêncio
      // durável, crons cancelados, item na Central) → sem rascunho algum.
      if (
        await deteccoesDeterministicasDoAssistido(pool, deps, {
          job,
          tenantId: job.organization_id,
          conversationId: payload.conversation_id,
          channelSessionId: payload.channel_session_id,
          leadId: job.contact_id,
          agent: operationAgent,
          log: deps.log,
          inboundMessageId: payload.inbound_message_id,
        })
      ) {
        return;
      }
      const { generateReplyDraft } = await import('./reply-drafts');
      if (!job.contact_id) throw new Error('reply_without_contact');
      await generateReplyDraft(pool, deps, {
        organizationId: job.organization_id,
        conversationId: payload.conversation_id,
        contactId: job.contact_id,
        channelId: payload.channel_session_id,
        boundary: currentExecutionBoundary() ?? undefined,
        agent: operationAgent,
      });
      return;
    }
    if (operationAgent?.pausedAt) return;
    // UMA RESPOSTA POR MENSAGEM: um turno que rodou antes deste pode ter lido a
    // mensagem que acordou este job e já respondido a ela — ver o cabeçalho de
    // `turno-ja-respondido.ts`, com o caso medido. A anotação vem DEPOIS da
    // pergunta e ANTES de `runAgentTurn` ler a conversa: é ela que deixa o
    // próximo turno fazer a mesma pergunta a respeito deste.
    const alvo = {
      organizationId: job.organization_id,
      contactId: job.contact_id,
      conversationId: payload.conversation_id,
      jobId: job.id,
    };
    // (C01, -c01.6) A reconsulta que o gancho antes do turno pediu
    // (`reconsultar_em_s`) roda sobre uma mensagem já respondida (pelo próprio
    // gancho): não passa por esta checagem.
    if (!reconsulta && (await ultimaInboundJaRespondida(pool, alvo))) {
      deps.log.info('turno pulado — outro turno já viu e respondeu a última mensagem do cliente', {
        job_id: job.id,
        conversation_id: payload.conversation_id,
        inbound_message_id: payload.inbound_message_id,
      });
      return;
    }
    // (C01, -c01.6) Nem anota a vista na reconsulta: o que o gancho envia nela não é
    // resposta à mensagem do cliente que ainda espera o job dela na fila, e quem decide
    // essa mensagem é o turno dela (com o gancho), não esta régua.
    if (!reconsulta) await anotarUltimaInboundVista(pool, alvo);
    await runAgentTurn(deps, job, pool, ctx, {
      resolvedAgent,
      channelSessionId: payload.channel_session_id,
      conversationId: payload.conversation_id,
      inboundMessageId: payload.inbound_message_id,
      buildOpening: ({
        previous,
        leadState,
        context,
        notesIndexBlock,
        projeta,
        entregues,
        compromissosBlock,
        origemBlock,
        currentInboundText,
      }) =>
        buildOpeningMessage(
          previous,
          leadState,
          context,
          notesIndexBlock,
          projeta,
          entregues,
          compromissosBlock,
          currentInboundText,
          origemBlock,
        ),
    });
  };
}
