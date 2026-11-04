/**
 * Tool consolidada `get_lead_context` pós-fusão: o payload CURADO (contato +
 * últimas N mensagens) agora vem de LEITURA DIRETA das tabelas canônicas do CRM
 * (contacts/conversations/messages — mesmo banco), não mais de tools MCP.
 *
 * Garantias preservadas do design original:
 *   - org-scoped: TODA query filtra organization_id + contact_id de fonte
 *     confiável (closure do job — regra dura nº 1), nunca de payload;
 *   - erro vira MENSAGEM DE ENSINO pt-br pro modelo, nunca stack cru;
 *   - determinístico: mesmo input ⇒ mesmo payload byte-a-byte (truncamento é
 *     função pura do conteúdo);
 *   - is_blocked lido DIRETO da fonte (contacts) — não existe mais cache.
 */
import type { Queryable } from '../../queue/queue';
import type { CrmEdgeConfig } from './mcp-client';
import { deriveLgpdFromContact, type LgpdInput } from '../../guardrails/lgpd/legal-basis';
import { isoLocalComOffset } from '@/lib/tempo/agora';
import { logger } from '@/lib/logger';
import { nomeDoContato } from '@/lib/contacts/rotulo-do-contato';
import { TEXTO_DA_RESPOSTA_DE_FORMULARIO, textoDaRespostaDeFormulario } from '@/lib/channels/interativo';
import { projetarCamposDoCard, lerCardDoContato } from './card-do-contato';
import { marcaDaImagemEnviada } from '../../agent/c01-imagens';

/**
 * Heurística conservadora de contagem: ~3,5 chars/token para pt-br (BPE real fica
 * entre 3,5 e 4; dividir por menos SUPERESTIMA tokens — erra pro lado seguro).
 */
export const CHARS_PER_TOKEN = 3.5;

export function countPayloadTokens(serialized: string): number {
  return Math.ceil(serialized.length / CHARS_PER_TOKEN);
}

/** Knobs do payload (env LEAD_CONTEXT_*; defaults documentados no .env.example). */
export interface LeadContextKnobs {
  /** Últimas N mensagens do histórico incluídas (default 20). */
  historyLimit: number;
  /** Teto do payload serializado, contado por countPayloadTokens (default 1000). */
  maxTokens: number;
}

/** Uma mensagem do histórico, já curada. */
export interface LeadContextMessage {
  direction: 'inbound' | 'outbound';
  /** Corpo textual; mídia usa o derivado (transcrição/visão/pdf) ou marcador [tipo]. */
  body: string;
  /**
   * ISO 8601 no FUSO DA ORGANIZAÇÃO, com o offset real daquele instante
   * (`2026-09-02T15:45:38-03:00`) — nunca UTC cru. Um agente instruído a ler o
   * horário de cada mensagem para decidir se a loja está aberta precisa da hora
   * de PAREDE do tenant, a mesma que o bloco `## Agora` do turno usa; entregar
   * aqui o `+00` do fuso da sessão do Postgres foi o defeito medido em produção
   * que `isoLocalComOffset` (lib/tempo/agora.ts) existe para consertar. Ainda
   * parseável por `Date.parse` (o offset preserva o instante exato).
   */
  sent_at: string;
  /** Metadados de mídia (Onda 3): presentes só em mensagens com mídia. */
  type?: string;
  media_storage_path?: string | null;
  media_mime?: string | null;
  /**
   * (C01, -c01.5) Resposta de formulário (WhatsApp Flows, `nfm_reply`). O texto dela é
   * o resumo do gancho ou as respostas montadas, não a fala do cliente: fica fora das
   * checagens determinísticas da entrada (pedido de humano, palavra de passagem,
   * suspeita de opt-out — `semRespostasDeFormulario`). Ausente nas outras mensagens.
   */
  formulario?: true;
}

/**
 * A última decisão HUMANA sobre a próxima ação que o agente propôs.
 *
 * Sem isto, gravar a recusa não servia para nada: a Wave 4 mostrava a decisão ao
 * humano e a escondia de quem precisava dela — evento sem consumer, e o agente
 * reproporia o que já foi negado. A promessa do épico é que o que o humano
 * decide vira contexto que a IA usa para retomar.
 *
 * `action` viaja junto porque "aprovado" sem dizer O QUÊ não serve ao próximo
 * turno.
 */
export interface UltimaDecisaoHumana {
  action: string;
  decision: 'approved' | 'dismissed';
  at: string;
}

/**
 * N7 — o desfecho da última proposta com desfecho real, para o agente não
 * oferecer de novo o que já foi recusado (nem comemorar o que já foi aceito).
 *
 * OPCIONAL no tipo pelo MESMO motivo de `contact_id` (ver acima): exigir
 * obrigaria a editar fixtures em `tests/invariants/**`, que é congelado. A
 * produção (getLeadContext) sempre o preenche; quem lê trata ausente como
 * "sem proposta com desfecho".
 */
export interface UltimaProposta {
  status: string;
  total_cents: number;
  decision_reason: string | null;
  numero: number | null;
  ano: number | null;
}

/** Payload curado que o modelo recebe. */
export interface LeadContext {
  /** ⚠️ É o id do CONTATO, não de um lead do funil. Ver `contact_id` abaixo. */
  lead_id: string;
  /**
   * O mesmo valor de `lead_id`, com o nome verdadeiro (issue #509).
   *
   * OPCIONAL no tipo, e não por preguiça: exigir o campo obrigaria a editar
   * fixtures em `tests/invariants/**`, que é CONGELADO pelo hook de governança
   * (`loop/hooks/freeze-invariants.sh` — invariante existente não se edita). A
   * produção sempre o preenche; quem constrói contexto à mão num teste não
   * precisa dele.
   */
  contact_id?: string;
  contact: {
    name: string | null;
    phone: string | null;
    email: string | null;
    tags: string[];
    /** contacts.is_blocked lido NESTE turno (fonte da verdade do gate 1). */
    is_blocked: boolean;
    /**
     * Spec 21: `contacts.is_personal` lido NESTE turno, ao lado do bloqueio.
     *
     * OPCIONAL no tipo pelo mesmo motivo de `contact_id`: exigir obrigaria a
     * editar fixtures em `tests/invariants/**`, que é congelado. A produção
     * sempre preenche; quem constrói contexto à mão num teste não precisa.
     */
    is_personal?: boolean;
  };
  conversation_id: string | null;
  previous_service?: { label: string; outcomes: string[] };
  /**
   * `null` quando nenhum humano decidiu nada sobre propostas deste contato.
   *
   * OBRIGATÓRIO, e a interrogação já foi tentada e revertida: com `?:` o
   * compilador fica calado sobre um `LeadContext` que nasce cego, e o próximo
   * a montar um esquece a decisão sem ninguém perceber — a cegueira silenciosa
   * que esta wave existe para matar. `get-lead-context-decisao.test.ts` cobre o
   * PRODUTOR; o tipo cobre todo mundo que constrói um contexto. São camadas
   * diferentes, não alternativas.
   */
  last_human_decision: UltimaDecisaoHumana | null;
  /**
   * N7 — desfecho da última proposta com desfecho real (`enviada`, `aceita`,
   * `recusada`, `vencida`). `null` quando só há rascunho aberto ou nenhuma
   * proposta: rascunho não é desfecho (pode ser o que o próprio agente acabou
   * de criar).
   */
  last_proposal?: UltimaProposta | null;
  /**
   * (C01, -c01.5) Os campos do card do funil, compactos (`camposCompactosDoCard`): só
   * valores curtos, sem chave `_`, sem JSON grande. Até aqui o turno não via campo
   * nenhum do card e o agente perguntava de novo o que já estava gravado (o formulário,
   * por exemplo). Ausente quando não há card ou campo legível. Opcional pelo mesmo
   * motivo de `contact_id`.
   */
  campos_do_card?: Record<string, string | number | boolean>;
  campos_do_card_vazios?: string[];
  campos_do_card_leitura?: 'lido' | 'sem_card_unico';
  campos_do_card_limites?: {
    omitidos: string[];
    truncados: string[];
    orientacao: string;
  };
  /** Últimas N mensagens, da mais antiga para a mais nova. */
  messages: LeadContextMessage[];
}

export type LeadContextErrorCode = 'lead_not_found' | 'crm_error' | 'crm_unavailable';

/**
 * Resultado da tool. `ok:false` é a mensagem de ensino pro modelo — pt-br,
 * instrutiva, sem stack e sem credencial.
 */
export type LeadContextResult =
  | { ok: true; context: LeadContext; tokenCount: number; lgpd: LgpdInput }
  | { ok: false; error: { code: LeadContextErrorCode; message: string } };

function teach(code: LeadContextErrorCode, message: string): LeadContextResult {
  return { ok: false, error: { code, message } };
}

interface ContactRow {
  name: string | null;
  display_name: string | null;
  email: string | null;
  phone_number: string | null;
  tags: string[] | null;
  is_blocked: boolean;
  /** Spec 21: espelha a coluna (o veto de envio e o esconderijo entram na fatia 2). */
  is_personal: boolean;
  source: string | null;
  consent: Record<string, unknown> | null;
  is_anonymized: boolean;
}

interface DecisionRow {
  type: string;
  payload: Record<string, unknown> | null;
  reason: string | null;
  performed_at: string;
}

/**
 * O texto vem do `payload.next_action`, não do `reason`.
 *
 * `reason` é a frase legível do humano ("Aprovou: ligar para o Carlos") e serve
 * à TELA; o payload guarda a ação crua, que é o que o próximo turno precisa
 * comparar com a proposta atual. Usar o reason obrigaria o modelo a desfazer o
 * prefixo em português — parsing de frase para recuperar dado que já existe
 * estruturado ao lado.
 */
function paraDecisao(row: DecisionRow): UltimaDecisaoHumana | null {
  const acao =
    typeof row.payload?.next_action === 'string' ? row.payload.next_action.trim() : '';
  if (acao === '') return null; // sem O QUÊ, dizer "aprovado" não ajuda ninguém.
  return {
    action: acao,
    decision: row.type === 'next_action_approved' ? 'approved' : 'dismissed',
    at: row.performed_at,
  };
}

interface HistoryRow {
  direction: 'inbound' | 'outbound';
  type: string;
  body: string | null;
  media_url: string | null;
  media_storage_path: string | null;
  media_mime: string | null;
  media_derived_text: string | null;
  sent_at: Date;
  e_formulario?: boolean | null;
  formulario_resposta?: unknown;
  formulario_processado?: boolean | null;
  status?: string | null;
  /** (C01) `metadata.c01_imagem`: o retrato da imagem da biblioteca gravado no envio. */
  c01_imagem?: unknown;
  /** (C01) Imagem da biblioteca que o atendimento mandou: vale no lugar do corpo. */
  marca_c01?: string;
}

/** (C01) A imagem da biblioteca aparece como enviada pelo atendimento, com a versão, o estado e
 * a descrição gravada no envio; sem isso ela virava `[image]`. */
export function marcarImagensDaBiblioteca(rows: HistoryRow[]): HistoryRow[] {
  return rows.map((m) => {
    const marca = marcaDaImagemEnviada(m);
    return marca ? { ...m, marca_c01: marca } : m;
  });
}

/**
 * (C01, -c01.5) `metadata.gancho_processado`: a decisão do gancho antes do turno sobre
 * esta resposta de formulário já foi aplicada (`gancho-antes-do-turno.ts`).
 */
export const MARCA_DE_PROCESSADO = 'gancho_processado';

/**
 * (C01, -c01.5) As colunas da resposta de formulário (`metadata.interactive`,
 * `nfm_reply`) que o corpo da mensagem lê: é formulário? o `response_json` lido, e se
 * o gancho já a processou (`MARCA_DE_PROCESSADO`).
 */
export const COLUNAS_DO_FORMULARIO = `(metadata->'interactive'->>'type') = 'nfm_reply' as e_formulario,
                  case when metadata->'interactive'->>'type' = 'nfm_reply'
                       then metadata->'interactive'->'response' end as formulario_resposta,
                  coalesce(metadata->>'${MARCA_DE_PROCESSADO}', '') = 'true' as formulario_processado`;

export async function getLeadContext(
  db: Queryable,
  _cfg: CrmEdgeConfig,
  input: {
    tenantId: string;
    leadId: string;
    conversationId?: string | null;
    fuso: string;
    /**
     * (C01, -c01.5) Mostrar os campos do card (`campos_do_card`)? Só o turno com o
     * gancho antes do turno ligado pede; sem ele, o contexto é o da -c01.3.
     */
    camposDoCard?: boolean;
  },
  knobs: LeadContextKnobs,
): Promise<LeadContextResult> {
  const { rows: contactRows } = await db.query<ContactRow>(
    `select name, display_name, email, phone_number, tags, is_blocked, is_personal, source, consent, is_anonymized
     from contacts where organization_id = $1 and id = $2`,
    [input.tenantId, input.leadId],
  );
  const contact = contactRows[0];
  if (!contact) {
    return teach(
      'lead_not_found',
      'não encontrei esse lead nesta organização — confira o lead antes de continuar; se o problema persistir, peça handoff humano.',
    );
  }

  // Daqui em diante tudo depende só do contato, e nada depende entre si além da
  // conversa (histórico e desfechos precisam do id dela). Cada `await` em série
  // era um RTT ao Supabase remoto antes do modelo responder; em paralelo, o turno
  // paga o mais lento. São no máximo 4 consultas em voo por contexto, e isso é o
  // formato das leituras, não um encaixe no pool: com vários chamadores juntos
  // (os turnos do worker, e também os rascunhos de resposta fora dele) a demanda
  // passa das 10 conexões do default do pg (knob DB_POOL_MAX). O pg enfileira e
  // nenhuma destas leituras segura conexão: o pior caso é espera, não erro.
  //
  // Conversa: a do job quando informada (fonte confiável); senão a 1:1 mais
  // recente do contato. Grupos NUNCA (regra dura nº 12).
  const conversaHistoricoEDesfechos = async (): Promise<{
    conversationId: string | null;
    history: HistoryRow[];
    previousOutcomes: Array<{ desfecho: string }>;
  }> => {
    let conversationId = input.conversationId ?? null;
    if (conversationId === null) {
      const { rows } = await db.query<{ id: string }>(
        `select id from conversations
         where organization_id = $1 and contact_id = $2 and is_group = false
         order by last_message_at desc nulls last limit 1`,
        [input.tenantId, input.leadId],
      );
      conversationId = rows[0]?.id ?? null;
    }
    const [history, { rows: previousOutcomes }] = await Promise.all([
      conversationId
        ? db
            .query<HistoryRow>(
              `select direction, type, body, media_url, media_storage_path, media_mime,
                      media_derived_text, sent_at, status, metadata -> 'c01_imagem' as c01_imagem,
                      ${COLUNAS_DO_FORMULARIO}
               from messages
               where organization_id = $1 and conversation_id = $2
                 and direction in ('inbound', 'outbound')
                 and exists(select 1 from conversations c where c.organization_id=$1 and c.id=$2
                   and ((messages.direction='inbound' and messages.service_revision=c.service_revision
                     and messages.demanda_id is not distinct from c.current_demanda_id)
                     or (messages.direction='outbound' and messages.sent_at >= c.service_started_at)))
               order by sent_at desc, id desc
               limit $3`,
              [input.tenantId, conversationId, knobs.historyLimit],
            )
            .then((r) => marcarImagensDaBiblioteca(r.rows.reverse()))
        : Promise.resolve<HistoryRow[]>([]),
      db.query<{ desfecho: string }>(
        `select distinct d.desfecho from demandas d join demanda_conversas dc on dc.demanda_id=d.id and dc.organization_id=d.organization_id
         where d.organization_id=$1 and dc.conversation_id=$2 and d.fechada_em is not null limit 5`,
        [input.tenantId, conversationId]),
    ]);
    return { conversationId, history, previousOutcomes };
  };

  // A decisão vem do BARRAMENTO (crm_lead_activities), não de coluna nova: a
  // timeline já é a memória compartilhada entre humano e agente, e foi para isso
  // que a Wave 3 a construiu. Outra fonte seria o segundo funil que este épico
  // existe para acabar.
  //
  // Filtra por `contact_id` porque deste lado da casa `leadId` é o CONTATO —
  // e é assim que a decisão chega mesmo que o negócio tenha mudado de mãos.
  const ultimaDecisao = async (): Promise<UltimaDecisaoHumana | null> => {
    const { rows: decisaoRows } = await db.query<DecisionRow>(
      `select type, payload, reason, performed_at::text as performed_at
       from crm_lead_activities
       where organization_id = $1
         and contact_id = $2
         and type in ('next_action_approved', 'next_action_dismissed')
       order by performed_at desc, id desc
       limit 1`,
      [input.tenantId, input.leadId],
    );
    return decisaoRows[0] ? paraDecisao(decisaoRows[0]) : null;
  };

  // N7 — o desfecho da última proposta com desfecho real, no contexto do
  // turno. `leadId` aqui é o CONTATO (ver o comentário da consulta acima) —
  // por isso o filtro é por `contact_id`, igual ao da decisão humana logo
  // acima. Rascunho é excluído NO SQL (nunca é "desfecho"). Falha aberta de
  // propósito: proposta é contexto auxiliar — se esta consulta falhar, o turno
  // segue sem ela em vez de morrer.
  const ultimaProposta = async (): Promise<UltimaProposta | null> => {
    try {
      const { rows: propostaRows } = await db.query<UltimaProposta>(
        `select status, total_cents, decision_reason, numero, ano
           from crm_proposals
          where organization_id = $1 and contact_id = $2
            and status in ('enviada', 'aceita', 'recusada', 'vencida')
          order by created_at desc
          limit 1`,
        [input.tenantId, input.leadId],
      );
      return propostaRows[0] ?? null;
    } catch (err) {
      logger.warn('lead-context: consulta de proposta falhou — contexto segue sem ela', {
        organizationId: input.tenantId,
        erro: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };

  // Campo indisponível não é campo vazio. Sem esta distinção o modelo repetia
  // perguntas e podia decidir sobre pagamento sem ter lido o card.
  const camposDoCardDoContato = async () => {
    if (input.camposDoCard !== true) return { campos: {}, omitidos: [], truncados: [], vazios: [], leitura: 'sem_card_unico' as const };
    try {
      const card = await lerCardDoContato(db, input.tenantId, input.leadId);
      return card ? { ...projetarCamposDoCard(card.campos, card.ordemDoFunil), leitura: 'lido' as const } : { campos: {}, omitidos: [], truncados: [], vazios: [], leitura: 'sem_card_unico' as const };
    } catch {
      logger.warn('lead-context: leitura do card indisponível', { organizationId: input.tenantId });
      return null;
    }
  };

  const [{ conversationId, history, previousOutcomes }, lastHumanDecision, last_proposal, projecaoDoCard] =
    await Promise.all([conversaHistoricoEDesfechos(), ultimaDecisao(), ultimaProposta(), camposDoCardDoContato()]);
  if (projecaoDoCard === null) {
    return teach('crm_unavailable', 'Não consegui ler os campos do negócio. Não trate isso como respostas ausentes; tente novamente ou peça ajuda à equipe.');
  }
  const campos_do_card = projecaoDoCard.campos;

  // LGPD: base legal derivada DIRETO do contato (fonte da verdade, mesmo banco).
  // isProspecting=false: o MVP é inbound + follow-up — ambos respondem a lead que
  // já engajou, nunca 1º toque frio (o veto de is_anonymized vale SEMPRE).
  const lgpd = deriveLgpdFromContact(
    {
      source: contact.source,
      consent: contact.consent,
      is_anonymized: contact.is_anonymized,
    },
    false,
  );

  const context = fitToBudget(
    {
      previous_service: { label: 'Histórico encerrado. Desfechos anteriores não são tarefas ou compromissos pendentes.', outcomes: previousOutcomes.map((d) => d.desfecho) },
      // ⚠️ `lead_id` aqui é, e sempre foi, o id do CONTATO (ver o comentário da
      // consulta acima e `inbound-turn.ts:1121`). O nome mente, e o modelo
      // acreditava: passava este valor ao parâmetro `lead_id` das ferramentas
      // de agenda, que espera um NEGÓCIO do funil. (issue #509)
      //
      // O campo antigo fica — ele circula por follow-up, case-reply e escalação,
      // e por invariantes congelados; trocar o nome custa uma wave inteira e
      // somar o certo custa uma linha. `contact_id` é a porta para o modelo
      // acertar; as descrições das ferramentas apontam para ela.
      lead_id: input.leadId,
      contact_id: input.leadId,
      contact: {
        name: nomeDoContato(contact),
        phone: contact.phone_number,
        email: contact.email,
        tags: contact.tags ?? [],
        is_blocked: contact.is_blocked,
        is_personal: contact.is_personal,
      },
      conversation_id: conversationId,
      last_human_decision: lastHumanDecision,
      last_proposal,
      ...(Object.keys(campos_do_card).length > 0 ? { campos_do_card } : {}),
      ...(input.camposDoCard ? { campos_do_card_leitura: projecaoDoCard.leitura } : {}),
      ...(projecaoDoCard.vazios.length ? {campos_do_card_vazios: projecaoDoCard.vazios} : {}),
      ...(projecaoDoCard.omitidos.length || projecaoDoCard.truncados.length ? {
        campos_do_card_limites: {
          omitidos: projecaoDoCard.omitidos,
          truncados: projecaoDoCard.truncados,
          orientacao: 'O resumo está incompleto. Consulte o negócio antes de usar esses campos; campo omitido não é resposta ausente.',
        },
      } : {}),
    },
    history,
    knobs.maxTokens,
    input.fuso,
  );
  if (countPayloadTokens(JSON.stringify(context)) > knobs.maxTokens) {
    return teach('crm_unavailable', 'Os dados do negócio excedem o orçamento do contexto. Não descarte respostas: peça ajuda à equipe para revisar o limite.');
  }
  return { ok: true, context, tokenCount: countPayloadTokens(JSON.stringify(context)), lgpd };
}

/** As colunas do CRM de que o corpo de UMA mensagem depende. */
export interface CorpoDaMensagemRow {
  type: string;
  body: string | null;
  media_url: string | null;
  media_storage_path: string | null;
  media_derived_text: string | null;
  /** (C01, -c01.5) `COLUNAS_DO_FORMULARIO`; ausentes em quem não as lê. */
  e_formulario?: boolean | null;
  formulario_resposta?: unknown;
  formulario_processado?: boolean | null;
  /** (C01) Imagem da biblioteca enviada pelo atendimento (`marcarImagensDaBiblioteca`). */
  marca_c01?: string;
}

/**
 * O corpo de UMA mensagem como o prompt o lê — UMA composição, DOIS leitores.
 *
 * O histórico (`fitToBudget`, logo abaixo) sempre compôs o corpo da linha. A
 * linha canônica do job (`inbound-turn.ts:loadInboundBodyForJob`) lia a coluna
 * `body` CRUA — as duas leem a MESMA linha por caminhos diferentes, e a
 * divergência não é teórica: áudio e foto chegam sem legenda, isto é, com `body`
 * NULL (o ingest do transporte devolve cedo quando a mensagem não tem texto,
 * nem URL de mídia, nem mídia), e o conteúdo é o derivado (transcrição/visão,
 * gravado DEPOIS pelo
 * `media-derive-worker` — a corrida) ou o marcador `[tipo]`. Lido cru, um áudio
 * transcrito valia `''` enquanto o texto do cliente estava no histórico logo
 * abaixo: a abertura anunciava "não há texto utilizável" sobre uma mensagem que
 * TEM texto, e a barreira do falso-vazio desarmava, porque
 * `claimsCurrentInboundIsEmpty` não arma sobre `''`. (issue #617)
 *
 * `@internal` só na intenção de não espalhar a receita: quem lê uma linha de
 * `messages` para o prompt passa por aqui, senão a composição volta a divergir.
 */
export function corpoDaMensagem(m: CorpoDaMensagemRow): string {
  if (m.marca_c01) return m.marca_c01;
  // (C01, -c01.5) Resposta de formulário ainda com o texto neutro e sem decisão do
  // gancho: o modelo lê as respostas montadas do `response_json`. Processada, vale o
  // corpo gravado (o resumo, ou o texto neutro que o gancho deixou de propósito, como
  // no formulário inválido).
  if (
    m.e_formulario === true &&
    m.formulario_processado !== true &&
    m.body === TEXTO_DA_RESPOSTA_DE_FORMULARIO
  ) {
    return textoDaRespostaDeFormulario(m.formulario_resposta);
  }
  const hasMedia = Boolean(m.media_storage_path || m.media_url);
  const derived = m.media_derived_text;
  // Onda 3: legenda e derivado (transcrição/visão/pdf) COEXISTEM, e o derivado
  // vem ENQUADRADO (frameMediaBody) — sem isso o agente caía no reflexo
  // "não consigo ver mídia" mesmo tendo o conteúdo. Sem derivado, marcador [tipo].
  return derived
    ? frameMediaBody(m.type, m.body, derived)
    : (m.body ?? (hasMedia ? `[${m.type}]` : ''));
}

/**
 * Encaixa o payload no orçamento (determinístico):
 *   1. mensagens mais ANTIGAS caem primeiro;
 *   2. restando uma única mensagem que ainda estoura, o corpo é cortado ao meio
 *      repetidamente até caber. Nunca erro fatal.
 */
function fitToBudget(
  base: Omit<LeadContext, 'messages'>,
  history: HistoryRow[],
  maxTokens: number,
  fuso: string,
): LeadContext {
  let messages: LeadContextMessage[] = history.map((m) => {
    const hasMedia = Boolean(m.media_storage_path || m.media_url);
    // A composição do corpo é UMA só, exportada logo acima: a linha canônica do
    // job passa pela mesma função. Duas receitas para a mesma linha foi o defeito
    // da #617 — o histórico mostrava o texto do áudio e a abertura dizia vazio.
    const body = corpoDaMensagem(m);
    return {
      direction: m.direction,
      // (C01, mapa de casos de 03/11, item 26) Envio nosso registrado como failed: sem confirmação de entrega. Sem a marca, o vídeo
      // que falhou entrava como "[video]" enviado, e a re-execução do turno dizia "pode assistir com calma".
      body: m.direction === 'outbound' && m.status === 'failed' ? `${MARCA_NAO_ENTREGUE} ${body}` : body,
      // Hora de PAREDE do tenant, não UTC cru — ver o comentário de `sent_at` na
      // interface acima e o cabeçalho de `isoLocalComOffset`.
      sent_at: isoLocalComOffset(m.sent_at, fuso),
      ...(hasMedia ? { type: m.type, media_storage_path: m.media_storage_path, media_mime: m.media_mime } : {}),
      ...(m.e_formulario === true ? { formulario: true as const } : {}),
    };
  });
  const build = (msgs: LeadContextMessage[]): LeadContext => ({ ...base, messages: msgs });
  const over = (msgs: LeadContextMessage[]): boolean =>
    countPayloadTokens(JSON.stringify(build(msgs))) > maxTokens;

  while (messages.length > 1 && over(messages)) {
    messages = messages.slice(1);
  }
  while (messages.length === 1 && messages[0]!.body.length > 0 && over(messages)) {
    messages = [{ ...messages[0]!, body: messages[0]!.body.slice(0, Math.floor(messages[0]!.body.length / 2)) }];
  }
  return build(messages);
}

/** (C01) Prefixo do envio nosso com `status = failed` (na hora ou pelo webhook). Não afirma que o cliente não recebeu: um "fetch failed" pode ser um aceite cuja resposta se perdeu. */
export const MARCA_NAO_ENTREGUE = '[ENVIO REGISTRADO COMO FALHOU: não há confirmação de entrega]';

/** Substantivo pt-br por tipo de mídia (p/ o enquadramento do derivado). */
const MEDIA_NOUN: Record<string, string> = {
  image: 'uma imagem',
  video: 'um vídeo',
  audio: 'um áudio',
  document: 'um documento (PDF)',
  sticker: 'uma figurinha',
};

/** Como toda mídia enquadrada começa — `textoDoClienteNaUltimaMensagem` a reconhece por ela. */
const INICIO_DA_MOLDURA_DE_MIDIA = '[Mídia do cliente:';

/**
 * Enquadra o derivado de mídia como PERCEPÇÃO do agente (Onda 3, ajuste pós-prova).
 * Sem isto, o modelo via a transcrição/descrição mas respondia "não consigo ver
 * mídia" por reflexo. O enquadramento diz explicitamente: o conteúdo já foi
 * processado; trate como se tivesse visto/ouvido; nunca negue a mídia. Legenda do
 * cliente (se houver) e conteúdo derivado coexistem. @internal exposto p/ teste.
 */
export function frameMediaBody(type: string, caption: string | null, derived: string): string {
  const noun = MEDIA_NOUN[type] ?? 'uma mídia';
  const parts = [
    `${INICIO_DA_MOLDURA_DE_MIDIA} ele enviou ${noun} e o sistema já processou o conteúdo pra você. ` +
      `Trate o texto abaixo como se você mesma tivesse visto/ouvido — NUNCA responda que não ` +
      `consegue ver/ouvir mídia. Comente ou use o conteúdo naturalmente.]`,
  ];
  if (caption && caption.trim() !== '') parts.push(`Legenda do cliente: ${caption.trim()}`);
  parts.push(`Conteúdo: ${derived}`);
  return parts.join('\n');
}

/**
 * O que o CLIENTE digitou na última mensagem dele, e nada que o sistema compôs
 * em volta — `''` quando ela é mídia. É o dado que sai para um fornecedor sob o
 * aceite "cada mensagem, sozinha" (o Jev, R4).
 *
 * O `body` de uma mídia no contexto é COMPOSTO (`corpoDaMensagem`): transcrição,
 * descrição da imagem ou texto do PDF, e a moldura de instrução do agente. Isso é
 * o que o sistema derivou, não o que o cliente mandou — nome, endereço e dado de
 * saúde de um laudo iriam junto. A moldura é conferida além do `type` porque o
 * derivado sobrevive à mídia apagada (a anonimização zera a mídia, não ele).
 *
 * ponytail: a legenda de uma mídia também fica de fora. Separá-la exigiria a
 * coluna crua no contexto; e o classificador de sempre respondeu sobre o corpo
 * composto, então comparar os dois ali não seria a mesma pergunta.
 */
export function textoDoClienteNaUltimaMensagem(messages: readonly LeadContextMessage[]): string {
  const ultima = messages.findLast((m) => m.direction === 'inbound');
  if (!ultima || ultima.type !== undefined || ultima.body.startsWith(INICIO_DA_MOLDURA_DE_MIDIA)) return '';
  return ultima.body;
}

/** @internal exposto p/ teste — não usar fora de testes. */
export const __test_fitToBudget = fitToBudget;
