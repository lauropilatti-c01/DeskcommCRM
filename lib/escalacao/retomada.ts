/**
 * Devolver o atendimento ao agente — a regra, num lugar só.
 *
 * ## O defeito que este arquivo existe para consertar
 *
 * `POST /conversations/[id]/reactivate-bot` limpava `bot_silenced_until` e
 * declarava `{ reactivated: true }`. Só que a passagem para humano tem TRÊS
 * travas, não uma, e ela soltava a mais fraca:
 *
 *   1. `contacts.force_human = true`   → `workers/ai-response-worker.ts` pula com
 *      `skip("force_human")`, `isLeadInHandoff` (harness) devolve true antes de
 *      qualquer chamada de modelo, e `before-send.ts` veta TODO envio com
 *      `(is_blocked or force_human) as stopped`;
 *   2. `conversations.assignee_kind = 'user'` → `skip("assigned_to_human")`;
 *   3. `conversations.bot_silenced_until` → a única que era limpa.
 *
 * Ninguém, em lugar nenhum do repo, escrevia `force_human = false`. Ou seja: o
 * botão de devolver o atendimento não devolvia nada, e o modo de falha era o pior
 * possível — a rota respondia sucesso e o agente ficava mudo para sempre.
 *
 * ## Por que a função e não a rota
 *
 * A tool do agente e a rota da tela precisam operar pela MESMA regra. Se a IA
 * devolvesse o atendimento por um caminho e a pessoa por outro, o sistema mentiria
 * para um dos dois — e este arquivo é justamente a prova de que isso acontece
 * quando a regra mora dentro do `route.ts`.
 *
 * `force_human` continua **irrevogável pelo agente** (a regra dura do harness):
 * quem chama isto decide devolver, e a tool que expõe esta função ao modelo é
 * marcada como capacidade de risco crítico — não entra ligada por pacote.
 *
 * ─── A trava PERMANENTE (issue 2379) ────────────────────────────────────────
 *
 * Existe uma segunda marca no contato, `contacts.ai_opt_out` (migration 0624):
 * "sempre atendimento humano". Ela é separada de `force_human` de propósito —
 * `force_human` nasce da escalação e morre aqui, e misturar os dois faria toda
 * escalação automática virar permanente.
 *
 * `ai_opt_out` é o pred que este arquivo consulta PRIMEIRO, antes de qualquer
 * escrita. Com ela ligada, devolver o comando é exatamente o gesto que a
 * operação pediu para não acontecer: a conversa ficaria com a IA de novo sem
 * ninguém decidir. Então a função recusa (`erro: "contato_sempre_humano"`) e o
 * estado volta intacto — silêncio, dono, `force_human` e autorização.
 *
 * A leitura sozinha não basta: a marca pode ser ligada entre ela e a escrita.
 * Por isso a PRIMEIRA escrita é a que limpa `force_human`, e ela carrega a
 * condição `ai_opt_out = false` no próprio UPDATE. Zero linhas = a marca está
 * ligada agora, e a função recusa antes de tocar em dono, silêncio ou
 * autorização. Se um passo seguinte falhar, a trava é restaurada.
 *
 * Os dois caminhos passam por aqui: o botão da tela/tool e o cron
 * `handoff-devolucao` (chama esta MESMA função com `origem.automatica`).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Actor } from "@/lib/api/handlers/types";
import { audit } from "@/lib/audit";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import { resolveActiveLeadForContact, type LeadCandidate } from "@/lib/leads/active-lead";
import { logger } from "@/lib/logger";
import { autorizarContatoParaIA } from "@/lib/ai/elegibilidade/autorizacao";

import { lerContinuidadeHumana, type ContinuidadeHumana } from "./continuidade";

export interface RetomadaDeps {
  /** Admin client (service role) OU client do request — os dois filtram org aqui. */
  supabase: SupabaseClient;
  organizationId: string;
  actor: Actor;
  requestId: string;
  apiTokenId?: string | null;
}

export type RetomadaFalha =
  | "conversation_not_found"
  /** Alguém assumiu a conversa entre a leitura e a escrita. */
  | "assignment_conflict"
  /** O sinal de retomada do follow-up não foi emitido — ver comentário abaixo. */
  | "resume_signal_failed"
  /**
   * Contato marcado "sempre atendimento humano" (`contacts.ai_opt_out`,
   * migration 0624 / issue 2379). NÃO é falha técnica e NÃO é corrida: é o
   * estado que a operação pediu, então o chamador loga como recusa esperada
   * (cron `handoff-devolucao`) em vez de como erro.
   */
  | "contato_sempre_humano"
  /**
   * A leitura da marca permanente falhou. Fail-closed: sem ler `ai_opt_out` não
   * dá para provar que a devolução é segura, então nada é escrito — mesmo
   * custo de um defeito de banco, e nunca o de devolver um contato que pediu
   * para ficar com humano.
   */
  | "contact_state_unreadable";

/**
 * De onde veio a devolução. Ausente = alguém clicou (tela ou tool do agente).
 * `automatica` = o prazo de `settings.routing.handoff_return_after_minutes`
 * venceu sem sinal humano (cron `handoff-devolucao`) — o rastro tem de dizer
 * isso, senão a linha do tempo mostra "devolvido ao agente" sem ninguém ter
 * devolvido, e quem lê procura o colega que clicou.
 */
export type OrigemDaRetomada = { automatica: { minutos: number; visto: EstadoVisto } };

/**
 * (C01) A conversa como o cron a viu ao escolhê-la. A devolução automática só
 * acontece se ela ainda está EXATAMENTE assim no instante da escrita: dono, hora em
 * que assumiu, última saída, passagem e silêncio. Qualquer ato humano no meio
 * (assumir, transferir, responder) muda uma dessas colunas e a escrita casa 0 linhas.
 */
export interface EstadoVisto {
  status: string | null;
  assignee_kind: string | null;
  assigned_to_user_id: string | null;
  assigned_to_user_name: string | null;
  assigned_at: string | null;
  bot_silenced_until: string | null;
  last_handoff_at: string | null;
  last_handoff_reason: string | null;
  last_outbound_at: string | null;
}

export type RetomadaResultado =
  | {
      ok: true;
      conversationId: string;
      /** true = já estava com o agente; a operação é idempotente. */
      jaEstavaComOAgente: boolean;
      continuidade: ContinuidadeHumana;
    }
  | { ok: false; erro: RetomadaFalha; detalhe?: string };

/** Status em que faz sentido devolver o comando ao agente (encerrada, não). */
const STATUS_REATIVAVEIS = new Set(["open", "pending", "claimed", "ai_handling"]);

interface ConversaRow {
  id: string;
  contact_id: string | null;
  status: string | null;
  assigned_to_user_id: string | null;
  assignee_kind: string | null;
  bot_silenced_until: string | null;
  channel_session_id: string | null;
}

/** Janela de 24 h do WhatsApp com folga: mensagem do lead mais velha que isto não pede turno. */
const IDADE_MAXIMA_DA_PENDENTE_MS = 23 * 60 * 60 * 1000;

export async function devolverAtendimentoAoAgente(
  deps: RetomadaDeps,
  input: { conversationId: string; origem?: OrigemDaRetomada },
): Promise<RetomadaResultado> {
  const { supabase, organizationId } = deps;
  const inicioDaDevolucao = new Date().toISOString();

  const { data: convData, error: convErr } = await supabase
    .from("conversations")
    .select("id, contact_id, status, assigned_to_user_id, assignee_kind, bot_silenced_until, channel_session_id")
    .eq("id", input.conversationId)
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (convErr) return { ok: false, erro: "conversation_not_found", detalhe: convErr.message };
  if (!convData) return { ok: false, erro: "conversation_not_found" };
  const conv = convData as unknown as ConversaRow;
  // (C01) Automática sem o estado visto não tem como provar que ninguém agiu: nada é escrito.
  if (input.origem && !input.origem.automatica.visto) {
    return { ok: false, erro: "assignment_conflict", detalhe: "devolução automática sem o estado visto" };
  }

  // (0) A TRAVA PERMANENTE (issue 2379) — ANTES de ler continuidade e, sobretudo,
  // antes de escrever qualquer coisa. `contacts.ai_opt_out` diz que este contato
  // é de atendimento humano para sempre, e a devolução é justamente o caminho
  // que antigamente desfazia a marca sem ninguém decidir (o cron automático
  // chama esta MESMA função). Nada aqui mexe em silêncio, dono, `force_human` nem
  // autorização: o estado volta intacto e quem chamou decide o que fazer com a
  // recusa. Fail-closed na leitura: erro de banco não pode virar devolução.
  let travaEstavaLigada = false;
  if (conv.contact_id !== null) {
    const { data: contatoData, error: contatoLeituraErr } = await supabase
      .from("contacts")
      .select("ai_opt_out, force_human")
      .eq("id", conv.contact_id)
      .eq("organization_id", organizationId)
      .maybeSingle();
    if (contatoLeituraErr) {
      return { ok: false, erro: "contact_state_unreadable", detalhe: contatoLeituraErr.message };
    }
    const contato = contatoData as { ai_opt_out?: boolean; force_human?: boolean } | null;
    if (contato?.ai_opt_out === true) return recusarSempreHumano(input, conv.contact_id);
    travaEstavaLigada = contato?.force_human === true;

    // (0b) A trava que ninguém soltava, AGORA a primeira escrita — e condicionada
    // à marca no MESMO comando. Sem esta linha as outras não servem de nada: os
    // três guards (worker nativo, harness, before-send) leem `force_human`.
    // `ai_opt_out` é NOT NULL, então `= false` é o mesmo que `is not true`.
    const { data: liberado, error: contatoErr } = await supabase
      .from("contacts")
      .update({ force_human: false })
      .eq("id", conv.contact_id)
      .eq("organization_id", organizationId)
      .eq("ai_opt_out", false)
      .select("id")
      .maybeSingle();
    if (contatoErr) {
      logger.error("[escalacao.retomada] force_human não foi limpo", {
        conversation_id: input.conversationId,
        error: contatoErr.message,
      });
      return { ok: false, erro: "assignment_conflict", detalhe: contatoErr.message };
    }
    // Zero linhas: a marca foi ligada depois da leitura acima. Nada mais é escrito.
    if (!liberado) return recusarSempreHumano(input, conv.contact_id);
  }

  const jaEstavaComOAgente =
    conv.assigned_to_user_id === null &&
    conv.bot_silenced_until === null &&
    conv.assignee_kind !== "user";

  // A continuidade é lida ANTES de mexer em qualquer coisa: depois da devolução o
  // chamado pode ser fechado por outro caminho e o rastro do que a pessoa fez
  // ficaria mais pobre justamente no momento em que ele importa.
  const continuidade = await lerContinuidadeHumana(
    supabase,
    organizationId,
    input.conversationId,
  );

  const proximoStatus = STATUS_REATIVAVEIS.has(conv.status ?? "")
    ? "ai_handling"
    : (conv.status ?? "open");

  if (input.origem) {
    const falha = await transferirSeNadaMudou(deps, input.conversationId, input.origem.automatica.visto, proximoStatus);
    if (falha) {
      await restaurarTrava(deps, conv.contact_id, travaEstavaLigada);
      return falha;
    }
  } else {
  // (1) Solta o dono humano pela regra que já existe (UPDATE + evento de
  // atribuição na MESMA transação). `p_enforce_expected: false` porque soltar é
  // idempotente por natureza: se outro release ganhou a corrida, o estado final
  // é o mesmo que queríamos.
  if (conv.assigned_to_user_id !== null) {
    const { error: releaseErr } = await supabase.rpc("fn_conversation_assign", {
      p_organization_id: organizationId,
      p_conversation_id: input.conversationId,
      p_to_user_id: null,
      p_reason: "release",
      p_expected_assignee: null,
      p_enforce_expected: false,
    });
    if (releaseErr) {
      await restaurarTrava(deps, conv.contact_id, travaEstavaLigada);
      return { ok: false, erro: "assignment_conflict", detalhe: releaseErr.message };
    }
  }

  // (2) Devolve o comando. `assignee_kind='ai'` exige `assigned_to_user_id is
  // null` (CHECK conversations_assignee_kind_coherence) — o filtro `.is(...)` é o
  // guarda otimista: se alguém assumiu entre o release e aqui, 0 linhas e a gente
  // reporta o conflito em vez de estourar a constraint.
  const { data: atualizada, error: updErr } = await supabase
    .from("conversations")
    .update({
      bot_silenced_until: null,
      last_handoff_at: null,
      last_handoff_reason: null,
      assignee_kind: "ai",
      status: proximoStatus,
      status_changed_at: new Date().toISOString(),
    })
    .eq("id", input.conversationId)
    .eq("organization_id", organizationId)
    .is("assigned_to_user_id", null)
    .select("id")
    .maybeSingle();
  if (updErr || !atualizada) {
    await restaurarTrava(deps, conv.contact_id, travaEstavaLigada);
    return updErr
      ? { ok: false, erro: "assignment_conflict", detalhe: updErr.message }
      : { ok: false, erro: "assignment_conflict" };
  }
  }

  // (3b) ELEGIBILIDADE: devolver o atendimento à IA é uma decisão humana
  // explícita — no gate `allowlist`, é ela que RE-AUTORIZA o contato. Sem isto,
  // o botão "devolver ao automático" apagaria as três travas de handoff e a IA
  // continuaria muda, porque `contacts.ai_authorized_at` seguiria nulo/expirado.
  if (conv.contact_id !== null) {
    await autorizarContatoParaIA(supabase, {
      organizationId,
      contactId: conv.contact_id,
      // A automática entra como regra de automação — é o que ela é — e não
      // como "manual": `ai_authorized_reason` é lido por quem investiga por
      // que a IA voltou a falar com um contato.
      reason: input.origem ? "automacao:devolucao_apos_prazo" : "retomada_manual",
    });
  }

  // (3c) A PASSAGEM SE FECHA. O episódio acabou sem ninguém assumir — e é isso
  // que `reconhecido_em` preenchido COM `reconhecido_por` nulo significa.
  //
  // Sem esta chamada o dedup do aviso impede a PRÓXIMA passagem de nascer: o
  // aviso daquela conversa continua `open`, o motor o trata como episódio vivo,
  // e o cliente que pedir um atendente de novo não gera aviso nenhum.
  //
  // `fn_passagem_devolvida` e não um `update` daqui: a policy da tabela é `for
  // select` apenas, então o client de sessão não tem `update` — de propósito,
  // para que ninguém reescreva um fato. Falha aqui NÃO derruba a devolução: o
  // comando já voltou para a IA, e um aviso que sobra é recuperável pela tela.
  const { error: passagemErr } = await supabase.rpc("fn_passagem_devolvida", {
    p_organization_id: organizationId,
    p_conversation_id: input.conversationId,
  });
  if (passagemErr) {
    logger.warn("[escalacao.retomada] passagem não foi fechada", {
      conversation_id: input.conversationId,
      error: passagemErr.message,
    });
  }

  // (4) Sinal durável de fim do episódio. AWAITED, não fire-and-forget, pela
  // mesma razão que a rota original documentava: é o ÚNICO produtor do sinal que
  // retoma um follow-up pausado por passagem a humano (lib/followup/reactivity.ts).
  // Perder aqui órfã o enrollment para sempre.
  const { error: emitErr } = await supabase.rpc("emit_event", {
    p_event_type: "ai.handoff_resolved",
    p_entity_kind: "conversation",
    p_entity_id: input.conversationId,
    p_payload: {
      conversation_id: input.conversationId,
      contact_id: conv.contact_id,
      organization_id: organizationId,
    },
    p_metadata: { source: "escalacao.retomada", request_id: deps.requestId },
    p_organization_id: organizationId,
  });
  if (emitErr) {
    return { ok: false, erro: "resume_signal_failed", detalhe: emitErr.message };
  }

  // (5) O input estruturado que a IA lê para retomar (invariante 2 da doutrina).
  if (conv.contact_id !== null && continuidade.houveAtendimentoHumano) {
    await gravarCheckpointDeRetomada(supabase, organizationId, conv.contact_id, continuidade);
  }

  // (5b) (C01, -c01.14) A mensagem que o lead mandou enquanto estava com humano
  // ficava sem resposta: a devolução não pedia turno. Depois do checkpoint, para o turno já lê o que a equipe fez.
  await pedirTurnoDaMensagemPendente(deps, conv, inicioDaDevolucao);

  // (6) Passagem de atendimento é evento de vida do negócio — a ida já emitia
  // `handoff_triggered` e a volta não emitia nada, então a linha do tempo mostrava
  // o cliente saindo para uma pessoa e nunca voltando.
  if (conv.contact_id !== null) {
    await emitirAtividadeDeRetomada(
      deps,
      conv.contact_id,
      input.conversationId,
      continuidade,
      input.origem,
    );
  }

  await audit({
    action: "ai.reactivated_by_agent",
    actorUserId: deps.actor.type === "user" ? deps.actor.id : null,
    actorApiTokenId: deps.apiTokenId ?? null,
    organizationId,
    resourceType: "conversation",
    resourceId: input.conversationId,
    requestId: deps.requestId,
    metadata: {
      actor_type: deps.actor.type,
      houve_atendimento_humano: continuidade.houveAtendimentoHumano,
      decisoes: continuidade.decisoes.length,
      notas: continuidade.notas.length,
      ...(input.origem ? { automatica: true, apos_minutos: input.origem.automatica.minutos } : {}),
    },
  });

  return { ok: true, conversationId: input.conversationId, jaEstavaComOAgente, continuidade };
}

/**
 * (C01, -c01.14) Pede o turno da IA para a última mensagem do lead se ela ficou
 * sem resposta. Mesmo evento de um texto novo (`reenfileirarTurno` em
 * `handoff-tecnico.ts`), então o dreno aplica as travas de sempre (status,
 * "ainda é a última inbound", coalescência). Aqui só o que o dreno não sabe:
 * idade, resposta posterior e pedido já feito depois do início da devolução
 * (a ponte provisória `c01.retomar_pendente` ou outra devolução). Falha só loga:
 * o comando já voltou para a IA.
 */
async function pedirTurnoDaMensagemPendente(
  deps: RetomadaDeps,
  conv: ConversaRow,
  inicioDaDevolucao: string,
): Promise<void> {
  const { supabase, organizationId } = deps;
  if (conv.contact_id === null || conv.channel_session_id === null) return;
  const falhou = (etapa: string, error: { message: string }) =>
    logger.warn("[escalacao.retomada] turno da mensagem pendente não pedido", {
      conversation_id: conv.id,
      etapa,
      error: error.message,
    });

  const { data: ultimaData, error: ultimaErr } = await supabase
    .from("messages")
    .select("id, type, sent_at, created_at")
    .eq("organization_id", organizationId)
    .eq("conversation_id", conv.id)
    .eq("direction", "inbound")
    .order("sent_at", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (ultimaErr) return falhou("ultima_inbound", ultimaErr);
  const ultima = ultimaData as { id: string; type: string; sent_at: string | null; created_at: string } | null;
  // Reação e mensagem de sistema não pedem resposta (mesma regra da ponte).
  if (!ultima || ultima.type === "reaction" || ultima.type === "system") return;
  if (Date.now() - Date.parse(ultima.sent_at ?? ultima.created_at) > IDADE_MAXIMA_DA_PENDENTE_MS) return;

  const { data: respostas, error: respostaErr } = await supabase
    .from("messages")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("conversation_id", conv.id)
    .eq("direction", "outbound")
    .gt("created_at", ultima.created_at)
    .limit(1);
  if (respostaErr) return falhou("resposta_posterior", respostaErr);
  if ((respostas ?? []).length > 0) return;

  const { data: pedidos, error: pedidoErr } = await supabase
    .from("event_log")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("event_type", "ai_agent.dispatch_requested")
    .eq("payload->>inbound_message_id", ultima.id)
    .gte("created_at", inicioDaDevolucao)
    .limit(1);
  if (pedidoErr) return falhou("pedido_existente", pedidoErr);
  if ((pedidos ?? []).length > 0) return;

  const { error } = await supabase.rpc("emit_event", {
    p_event_type: "ai_agent.dispatch_requested",
    p_entity_kind: "message",
    p_entity_id: ultima.id,
    p_payload: {
      organization_id: organizationId,
      conversation_id: conv.id,
      contact_id: conv.contact_id,
      channel_session_id: conv.channel_session_id,
      inbound_message_id: ultima.id,
    },
    p_metadata: {
      source: "retomada",
      request_id: deps.requestId,
      motivo: "devolvido_com_mensagem_pendente",
    },
    p_organization_id: organizationId,
  });
  if (error) falhou("emit_event", error);
}

function recusarSempreHumano(
  input: { conversationId: string; origem?: OrigemDaRetomada },
  contactId: string,
): RetomadaResultado {
  logger.info("[escalacao.retomada] devolução recusada: contato é sempre atendimento humano", {
    conversation_id: input.conversationId,
    contact_id: contactId,
    origem: input.origem ? "automatica" : "manual",
  });
  return { ok: false, erro: "contato_sempre_humano" };
}

/**
 * A devolução falhou depois de limpar `force_human`: a trava volta ao que era.
 * Devolver metade (conversa com humano e contato destravado) é pior que não
 * devolver. Falha aqui só loga — o erro original é o que o chamador precisa ver.
 */
/**
 * (C01) A troca da devolução AUTOMÁTICA, em UMA escrita condicional: solta o dono e
 * entrega à IA (as colunas que `fn_conversation_assign` muda no release, mais as da
 * devolução) só se a conversa está como o cron a viu. Assim nenhuma pessoa que
 * assumiu ou respondeu no meio perde a conversa (o release do clique usa
 * `p_enforce_expected: false`, e o UPDATE seguinte só exige dono nulo).
 *
 * Caso aberto não muda a linha da conversa, então ele é conferido logo DEPOIS da
 * troca e antes de qualquer turno: se apareceu (ou não deu para ler), a troca é
 * desfeita com outra escrita condicional, que só pega se ninguém mexeu depois de nós.
 * O histórico de atribuição (o mesmo insert da função do banco) só é gravado quando
 * a troca fica. Devolve null quando a troca ficou; senão, a falha para o chamador.
 */
async function transferirSeNadaMudou(
  deps: RetomadaDeps,
  conversationId: string,
  visto: EstadoVisto,
  proximoStatus: string,
): Promise<{ ok: false; erro: RetomadaFalha; detalhe?: string } | null> {
  const { supabase, organizationId } = deps;
  const escritoEm = new Date().toISOString();
  let troca = supabase
    .from("conversations")
    .update({
      assigned_to_user_id: null,
      assigned_to_user_name: null,
      assigned_at: null,
      unread_count_for_assignee: 0,
      bot_silenced_until: null,
      last_handoff_at: null,
      last_handoff_reason: null,
      assignee_kind: "ai",
      status: proximoStatus,
      status_changed_at: escritoEm,
      updated_at: escritoEm,
    })
    .eq("id", conversationId)
    .eq("organization_id", organizationId);
  for (const [coluna, valor] of Object.entries(visto)) {
    troca = valor === null ? troca.is(coluna, null) : troca.eq(coluna, valor);
  }
  const { data: trocada, error: trocaErr } = await troca.select("id").maybeSingle();
  if (trocaErr) return { ok: false, erro: "assignment_conflict", detalhe: trocaErr.message };
  // 0 linhas: alguém assumiu, transferiu ou respondeu depois da leitura. A pessoa ganhou.
  if (!trocada) return { ok: false, erro: "assignment_conflict" };

  const { data: casos, error: casoErr } = await supabase
    .from("agent_cases")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("conversation_id", conversationId)
    .in("status", ["awaiting_human", "escalated"])
    .limit(1);
  if (casoErr || (casos ?? []).length > 0) {
    // Só o que a troca mudou volta; a última saída não foi tocada e pode ter avançado.
    const { last_outbound_at: _naoTocada, ...antes } = visto;
    const { data: desfeita, error: desfazErr } = await supabase
      .from("conversations")
      .update({ ...antes, status_changed_at: escritoEm })
      .eq("id", conversationId)
      .eq("organization_id", organizationId)
      .eq("assignee_kind", "ai")
      .is("assigned_to_user_id", null)
      .eq("status_changed_at", escritoEm)
      .select("id")
      .maybeSingle();
    if (desfazErr || !desfeita) {
      logger.error("[escalacao.retomada] troca automática não foi desfeita com caso aberto", {
        conversation_id: conversationId,
        error: desfazErr?.message ?? casoErr?.message ?? "0 linhas",
      });
      return { ok: false, erro: "assignment_conflict", detalhe: "troca não desfeita com caso aberto" };
    }
    // Leitura do caso que falhou é defeito de banco (falha); caso aberto é recusa esperada.
    return casoErr
      ? { ok: false, erro: "assignment_conflict", detalhe: casoErr.message }
      : { ok: false, erro: "assignment_conflict" };
  }

  if (visto.assigned_to_user_id !== null) {
    const { error: eventoErr } = await supabase.from("conversation_assignment_events").insert({
      organization_id: organizationId,
      conversation_id: conversationId,
      from_user_id: visto.assigned_to_user_id,
      to_user_id: null,
      changed_by: null,
      reason: "release",
    });
    if (eventoErr) {
      logger.error("[escalacao.retomada] histórico do release automático não gravado", {
        conversation_id: conversationId,
        error: eventoErr.message,
      });
    }
  }
  return null;
}

async function restaurarTrava(
  deps: RetomadaDeps,
  contactId: string | null,
  estavaLigada: boolean,
): Promise<void> {
  if (contactId === null || !estavaLigada) return;
  const { error } = await deps.supabase
    .from("contacts")
    .update({ force_human: true })
    .eq("id", contactId)
    .eq("organization_id", deps.organizationId);
  if (error) {
    logger.error("[escalacao.retomada] force_human não foi restaurado após falha", {
      contact_id: contactId,
      error: error.message,
    });
  }
}

/**
 * O texto do que a pessoa fez entra na memória durável do lead.
 *
 * Escolhido em vez de uma tabela nova porque `lead_checkpoints` já É o lugar onde
 * o agente busca contexto na abertura de TODO turno (`latestCheckpoint` →
 * `ritualBlocks` → bloco "Resumo acumulado da conversa"). Criar uma superfície
 * paralela exigiria um leitor novo no motor, e uma peça que só o autor sabe
 * consultar é ilha — a doutrina do sistema vivo é exatamente contra isso.
 *
 * O resumo é ACRESCENTADO ao anterior, nunca substituído: sobrescrever apagaria o
 * histórico da conversa justamente para contar um pedaço dela.
 */
async function gravarCheckpointDeRetomada(
  supabase: SupabaseClient,
  organizationId: string,
  contactId: string,
  continuidade: ContinuidadeHumana,
): Promise<void> {
  const { data: anteriorData } = await supabase
    .from("lead_checkpoints")
    .select("commitments, objections, next_action, rolling_summary")
    .eq("organization_id", organizationId)
    .eq("contact_id", contactId)
    .order("seq", { ascending: false })
    .limit(1)
    .maybeSingle();
  const anterior = (anteriorData ?? null) as {
    commitments: unknown;
    objections: unknown;
    next_action: string | null;
    rolling_summary: string | null;
  } | null;

  const acumulado = (anterior?.rolling_summary ?? "").trim();
  const { error } = await supabase.from("lead_checkpoints").insert({
    organization_id: organizationId,
    contact_id: contactId,
    // Não nasceu de um run do agente — a pessoa é que devolveu o atendimento.
    job_id: null,
    commitments: anterior?.commitments ?? [],
    objections: anterior?.objections ?? [],
    next_action: continuidade.pendenciaComOCliente ?? anterior?.next_action ?? null,
    rolling_summary:
      acumulado === "" ? continuidade.resumo : `${acumulado}\n\n${continuidade.resumo}`,
  });
  if (error) {
    // Sem o checkpoint o agente volta CEGO — isso é degradação de verdade, e
    // silenciar aqui reproduziria o defeito que este arquivo conserta.
    logger.error("[escalacao.retomada] checkpoint de retomada não foi gravado", {
      contact_id: contactId,
      error: error.message,
    });
  }
}

/** A volta na linha do tempo do negócio. Fire-and-forget: timeline não derruba operação. */
async function emitirAtividadeDeRetomada(
  deps: RetomadaDeps,
  contactId: string,
  conversationId: string,
  continuidade: ContinuidadeHumana,
  origem?: OrigemDaRetomada,
): Promise<void> {
  const { data: leadsData } = await deps.supabase
    .from("crm_leads")
    .select("id, organization_id, pipeline_id, status, last_activity_at, created_at")
    .eq("organization_id", deps.organizationId)
    .eq("contact_id", contactId);
  const { data: defaultPipeline } = await deps.supabase
    .from("crm_pipelines")
    .select("id")
    .eq("organization_id", deps.organizationId)
    .eq("is_default", true)
    .eq("is_archived", false)
    .limit(1)
    .maybeSingle();

  const alvo = resolveActiveLeadForContact((leadsData ?? []) as LeadCandidate[], {
    defaultPipelineId: (defaultPipeline as { id: string } | null)?.id ?? null,
  });
  if (!alvo.routed) return;

  const resultado = await emitLeadActivity(deps.supabase, {
    organizationId: deps.organizationId,
    leadId: alvo.leadId,
    contactId,
    type: "handoff_resolved",
    sourceModule: "escalacao.retomada",
    sourceId: conversationId,
    actor: deps.actor,
    reason: origem
      ? `Atendimento devolvido ao agente automaticamente após ${origem.automatica.minutos} min sem resposta da equipe`
      : continuidade.houveAtendimentoHumano
        ? "Atendimento devolvido ao agente com o registro do que a equipe decidiu"
        : "Atendimento devolvido ao agente",
    payload: {
      conversation_id: conversationId,
      decisoes: continuidade.decisoes.length,
      notas: continuidade.notas.length,
      ...(origem ? { automatica: true, apos_minutos: origem.automatica.minutos } : {}),
    },
  });
  if (!resultado.ok) {
    logger.warn("[escalacao.retomada] atividade da volta não foi gravada", {
      conversation_id: conversationId,
      error: resultado.error,
    });
  }
}
