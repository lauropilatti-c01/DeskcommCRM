import { cederCadenciaAoRetornoC01, prepararRetornoComercialC01, JANELA_RETORNO_C01 } from "./c01-retorno";
import { comTravaDeEfeito, type TravaDeEfeito } from "@/lib/agent-engine/db/trava-de-efeito";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { lerJanelaDeFollowup } from "@/lib/agent-engine/agent/janela-de-followup";
import type { JanelaDeAtendimento } from "@/lib/agent-engine/agent/janela-de-atendimento";
import { beginServiceAtOrigin } from "@/lib/atendimento/origem";
/**
 * O retorno agendado do lado do CRM — adaptador de banco + as operações que a
 * capacidade da IA e a tela do humano compartilham.
 *
 * A REGRA mora em `./retorno.ts` (janela, guard anti-empilhamento, derivação da
 * situação) e é a mesma que o motor do agente executa sobre `pg.Pool`. Aqui fica
 * o que só existe deste lado: o acesso via client do Supabase, a resolução do
 * negócio a que o retorno pertence e a emissão da atividade na timeline.
 *
 * ⚠️ CLIENT SERVICE-ROLE BYPASSA RLS. Toda query filtra `organization_id`
 * explicitamente, e o id da organização vem sempre de fonte confiável (JWT do
 * humano ou contexto do agente), nunca do payload de quem chamou.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Actor } from "@/lib/api/handlers/types";
import { resolveActiveLeadForContact, type LeadCandidate } from "@/lib/leads/active-lead";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import { registraFalhaDeAtividade } from "@/lib/leads/activity-write-failure";
import type { ActivityType } from "@/lib/leads/activity-vocabulary";

import { resolveJanelaDeRetorno, type JanelaDeRetorno } from "./janela";
import {
  agendaRetorno,
  cancelaRetorno,
  listaRetornos,
  situacaoDoRetorno,
  type AgendaRetornoInput,
  type ResultadoDoAgendamento,
  type ResultadoDoCancelamento,
  type RetornoAgendado,
  type RetornoDb,
} from "./retorno";

/** As colunas que descrevem um retorno. Uma lista só — leitura e escrita. */
const COLUNAS =
  "id, contact_id, next_run_at, enabled, payload, cancelled_at, cancel_reason, last_error";

interface LinhaDeCron {
  id: string;
  contact_id: string;
  next_run_at: string;
  enabled: boolean;
  payload: Record<string, unknown> | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  last_error: string | null;
}

function texto(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function paraRetorno(row: LinhaDeCron): RetornoAgendado {
  const payload = row.payload ?? {};
  return {
    id: row.id,
    contactId: row.contact_id,
    quando: row.next_run_at,
    prometidoPara: texto(payload.promised_at),
    situacao: situacaoDoRetorno({
      enabled: row.enabled,
      cancelled_at: row.cancelled_at,
      last_error: row.last_error,
      payload: row.payload,
    }),
    motivo: texto(payload.reason) ?? "Retorno agendado",
    promessa: texto(payload.promise),
    canceladoEm: row.cancelled_at,
    motivoDoCancelamento: row.cancel_reason,
    origem: texto(payload.source),
  };
}

/** Erro do agendamento quando a conversa do pedido da equipe deixou de ser a atual do contato. */
export const CONVERSA_DIFERENTE = "retorno_conversa_diferente";
function conversaDoPedido(payload: { equipe?: Record<string, unknown> } | undefined): string | null {
  const c = payload?.equipe?.conversation_id;
  return typeof c === "string" ? c : null;
}

/**
 * Adaptador do `RetornoDb` sobre o Supabase.
 *
 * Os filtros `kind='at'` + `job_kind='followup_turn'` estão em TODA query de
 * propósito: `cron_jobs` também guarda watchdog e flywheel, e um cancelamento
 * que alcançasse a linha errada desligaria um mecanismo que ninguém pediu para
 * desligar — silenciosamente, porque a tabela é a mesma.
 */
export function criaRetornoDbSupabase(admin: SupabaseClient): RetornoDb {
  return {
    ...adaptadorSupabase(admin),
    comExclusividade: (orgId, contactId, executar) => comTravaDeEfeito(
      getRequestPool(), `callback:${orgId}:${contactId}`, (trava) => executar(adaptadorSupabase(admin, trava)),
    ),
  };
}

function adaptadorSupabase(admin: SupabaseClient, trava?: TravaDeEfeito): RetornoDb {
  const base = () =>
    admin.from("cron_jobs").select(COLUNAS).eq("kind", "at").eq("job_kind", "followup_turn");

  return {
    cederCadenciaComercial: async (org, contact) => {
      if (!trava) throw new Error("c01_callback_lock_missing");
      await trava.conferir();
      await cederCadenciaAoRetornoC01(trava.db, org, contact);
    },
    async buscaRetornoVivo(orgId, contactId) {
      const { data, error } = await base()
        .eq("organization_id", orgId)
        .eq("contact_id", contactId)
        .eq("enabled", true)
        .order("next_run_at", { ascending: true })
        .limit(1);
      if (error) throw new Error(`retorno_vivo_query_failed: ${error.message}`);
      const row = (data ?? [])[0] as LinhaDeCron | undefined;
      return row ? paraRetorno(row) : null;
    },

    async insere(orgId, input) {
      // (C01, -c01.34) Pedido da equipe nasce preso a uma conversa: o banco confere, no mesmo
      // passo que abre o atendimento, que ela ainda é a atual do contato. Nada é gravado se não for.
      const esperada = conversaDoPedido(input.payload);
      let observada: unknown;
      if (esperada) {
        const { data, error } = await admin.rpc("fn_service_boundary", { p_org: orgId, p_conversation: esperada });
        if (error) throw new Error(`retorno_boundary_failed: ${error.message}`);
        if (!data || (data as { contact_id?: unknown }).contact_id !== input.contactId) throw new Error(CONVERSA_DIFERENTE);
        observada = data;
      }
      const boundary = await beginServiceAtOrigin(admin, orgId, input.contactId, undefined, observada).catch((e: unknown) => {
        throw esperada && /service_stale/.test(String((e as { message?: unknown })?.message ?? e)) ? new Error(CONVERSA_DIFERENTE) : e;
      });
      if (esperada && boundary.conversation_id !== esperada) throw new Error(CONVERSA_DIFERENTE);
      await trava?.conferir();
      const { data, error } = await admin
        .from("cron_jobs")
        .insert({
          organization_id: orgId,
          contact_id: input.contactId,
          kind: "at",
          job_kind: "followup_turn",
          next_run_at: input.quando.toISOString(),
          payload: { ...input.payload, conversation_id: boundary.conversation_id, service_boundary: boundary },
        })
        .abortSignal(trava?.signal ?? new AbortController().signal)
        .select(COLUNAS)
        .single();
      if (error || !data) {
        throw new Error(`retorno_insert_failed: ${error?.message ?? "sem linha"}`);
      }
      return paraRetorno(data as unknown as LinhaDeCron);
    },

    async reagenda(orgId, anterior, input) {
      // Preserva fronteira/conversa e metadados do job; igualdade do payload
      // também impede sobrescrever uma edição concorrente que manteve a hora.
      const { data: atual, error: erro } = await base()
        .eq("organization_id", orgId).eq("id", anterior.id)
        .eq("contact_id", anterior.contactId).eq("enabled", true).maybeSingle();
      if (erro) throw new Error(`retorno_query_failed: ${erro.message}`);
      if (!atual) return null;
      const linha = atual as unknown as LinhaDeCron;
      // (C01, c01.38) A mensagem com hora marcada da vendedora não se reagenda por aqui: só pela tela dela.
      if (linha.payload?.source === "c01_agendada") return null;
      const esperada = conversaDoPedido(input.payload);
      if (esperada && linha.payload?.conversation_id !== esperada) return null;
      // (C01, -c01.34) Só substitui o pedido que a pessoa viu na prévia; outro no meio vence.
      const substitui = (input.payload?.equipe as { substitui_pedido_id?: unknown } | undefined)?.substitui_pedido_id;
      if (esperada && (linha.payload?.equipe as { pedido_id?: unknown } | undefined)?.pedido_id !== substitui) return null;
      if (new Date(linha.next_run_at).getTime() !== Date.parse(anterior.quando) ||
          texto(linha.payload?.promised_at) !== anterior.prometidoPara) return null;
      await trava?.conferir();
      let q = admin.from("cron_jobs").update({
        next_run_at: input.quando.toISOString(),
        payload: { ...(linha.payload ?? {}), ...input.payload },
        updated_at: new Date().toISOString(), attempts: 0, last_error: null,
      }).eq("organization_id", orgId).eq("id", anterior.id)
        .eq("contact_id", anterior.contactId).eq("kind", "at").eq("job_kind", "followup_turn")
        .eq("enabled", true).is("cancelled_at", null).eq("next_run_at", linha.next_run_at);
      q = linha.payload === null ? q.is("payload", null) : q.filter("payload", "eq", JSON.stringify(linha.payload));
      const { data, error } = await q.abortSignal(trava?.signal ?? new AbortController().signal).select(COLUNAS).maybeSingle();
      if (error) throw new Error(`retorno_reschedule_failed: ${error.message}`);
      return data ? paraRetorno(data as unknown as LinhaDeCron) : null;
    },

    async buscaPorId(orgId, retornoId) {
      const { data, error } = await base()
        .eq("organization_id", orgId)
        .eq("id", retornoId)
        .maybeSingle();
      if (error) throw new Error(`retorno_query_failed: ${error.message}`);
      return data ? paraRetorno(data as unknown as LinhaDeCron) : null;
    },

    async marcaCancelado(orgId, retornoId, quando, motivo) {
      // `enabled = true` no WHERE É a trava: entre a leitura e a escrita o cron
      // pode ter disparado. Perder a corrida devolve 0 linhas, e quem chamou
      // trata como "já encerrado" — nunca como sucesso.
      const { data, error } = await admin
        .from("cron_jobs")
        .update({
          enabled: false,
          cancelled_at: quando.toISOString(),
          cancel_reason: motivo.slice(0, 200),
          updated_at: quando.toISOString(),
        })
        .eq("organization_id", orgId)
        .eq("id", retornoId)
        .eq("enabled", true)
        .select("id");
      if (error) throw new Error(`retorno_cancel_failed: ${error.message}`);
      return (data ?? []).length > 0;
    },

    async lista(orgId, contactId, limite) {
      const { data, error } = await base()
        .eq("organization_id", orgId)
        .eq("contact_id", contactId)
        .order("next_run_at", { ascending: false })
        .limit(limite);
      if (error) throw new Error(`retorno_lista_failed: ${error.message}`);
      return ((data ?? []) as unknown as LinhaDeCron[]).map(paraRetorno);
    },
  };
}

// ---------------------------------------------------------------------------
// A quem o retorno pertence
// ---------------------------------------------------------------------------

/**
 * O retorno viaja por CONTATO (`cron_jobs.contact_id`) e a timeline pertence a um
 * NEGÓCIO (`crm_lead_activities.lead_id`, NOT NULL). Este é o ponteiro entre os
 * dois — e ele pode legitimamente não achar negócio nenhum.
 */
export interface AlvoDoRetorno {
  contactId: string;
  /** `null` = a pessoa não tem negócio aberto, ou tem mais de um empatado. */
  leadId: string | null;
}

export type ResolucaoDoAlvo =
  | { ok: true; alvo: AlvoDoRetorno }
  | { ok: false; codigo: "negocio_nao_encontrado" | "negocio_sem_contato" | "cliente_nao_encontrado" };

/**
 * De qual pessoa e de qual negócio é este retorno.
 *
 * Com `leadId`, o alvo é exato — é a forma preferida, e a única em que a
 * timeline nunca cai no lugar errado. Com `contactId`, o negócio é resolvido
 * pelo MESMO `resolveActiveLeadForContact` que o motor usa: quando há ambiguidade
 * ele NÃO adivinha, e o retorno é agendado com `leadId: null`. Agendar sem linha
 * na timeline é pior que não agendar? Não: o retorno é o anti-morte, e a
 * ausência dele é a morte que a doutrina proíbe. A perda de rastro vira evento.
 */
export async function resolveAlvoDoRetorno(
  admin: SupabaseClient,
  orgId: string,
  ref: { leadId?: string | null; contactId?: string | null },
): Promise<ResolucaoDoAlvo> {
  if (ref.leadId) {
    const { data, error } = await admin
      .from("crm_leads")
      .select("id, contact_id")
      .eq("organization_id", orgId)
      .eq("id", ref.leadId)
      .maybeSingle();
    if (error) throw new Error(`alvo_query_failed: ${error.message}`);
    if (data) {
      const contactId = (data as { contact_id: string | null }).contact_id;
      // Sem contato não há para quem voltar a falar: o retorno nasceria com um
      // horário e nenhum destinatário, e dispararia um turno que não tem canal.
      if (!contactId) return { ok: false, codigo: "negocio_sem_contato" };
      return { ok: true, alvo: { contactId, leadId: ref.leadId } };
    }
    // ⚠️ NÃO EXISTIR NÃO PODE MATAR A DEMANDA QUANDO O CLIENTE VEIO JUNTO.
    //
    // Achado num turno de modelo REAL: com `lead_id` opcional na assinatura, o
    // modelo preencheu `00000000-0000-0000-0000-000000000000` — o placeholder que
    // ele usa para "não tenho este campo" — E mandou um `contact_id` correto,
    // vindo da busca que ele acabara de fazer. A precedência antiga deixava o
    // campo-lixo envenenar a chamada boa: eu recusava com "confira a capacidade
    // de listar oportunidades" tendo em mãos tudo o que precisava.
    //
    // Só cai aqui quando o id NÃO RESOLVE NADA nesta organização — não há negócio
    // certo a preservar, então usar o cliente é estritamente melhor que recusar.
    // Se o id resolvesse para outro negócio, a precedência do lead continuaria
    // valendo, que é o que impede o retorno de cair no card errado.
    if (!ref.contactId) return { ok: false, codigo: "negocio_nao_encontrado" };
  }

  if (!ref.contactId) return { ok: false, codigo: "cliente_nao_encontrado" };

  const { data: contato, error: contatoErr } = await admin
    .from("contacts")
    .select("id")
    .eq("organization_id", orgId)
    .eq("id", ref.contactId)
    .maybeSingle();
  if (contatoErr) throw new Error(`alvo_query_failed: ${contatoErr.message}`);
  if (!contato) return { ok: false, codigo: "cliente_nao_encontrado" };

  const { data: candidatos } = await admin
    .from("crm_leads")
    .select("id, organization_id, pipeline_id, status, last_activity_at, created_at")
    .eq("organization_id", orgId)
    .eq("contact_id", ref.contactId);

  const { data: padrao } = await admin
    .from("crm_pipelines")
    .select("id")
    .eq("organization_id", orgId)
    .eq("is_default", true)
    .eq("is_archived", false)
    .limit(1)
    .maybeSingle();

  const rota = resolveActiveLeadForContact((candidatos ?? []) as LeadCandidate[], {
    defaultPipelineId: (padrao as { id: string } | null)?.id ?? null,
  });

  return {
    ok: true,
    alvo: { contactId: ref.contactId, leadId: rota.routed ? rota.leadId : null },
  };
}

// ---------------------------------------------------------------------------
// Atividade
// ---------------------------------------------------------------------------

interface AtividadeDoRetorno {
  orgId: string;
  alvo: AlvoDoRetorno;
  tipo: ActivityType;
  actor: Actor;
  reason: string;
  payload: Record<string, unknown>;
  origem: string;
  requestId?: string;
}

/**
 * A linha na timeline — falha BAIXO, mas falha CONTADA.
 *
 * O retorno já foi agendado (ou cancelado) quando chegamos aqui: bloquear a
 * operação porque a timeline caiu deixaria o anti-morte refém do registro. Mas
 * falhar baixo é escolher não bloquear, nunca escolher não contar — a perda vira
 * `event_log` via `registraFalhaDeAtividade`, como nos demais emissores.
 *
 * Sem negócio a que pertencer, não há linha possível (`lead_id` é NOT NULL) e o
 * que resta é registrar que o rastro não coube em lugar nenhum.
 */
async function registraAtividade(
  admin: SupabaseClient,
  input: AtividadeDoRetorno,
): Promise<void> {
  if (!input.alvo.leadId) {
    await registraFalhaDeAtividade(admin, {
      organizationId: input.orgId,
      // Sem lead não há âncora; o contato é o que se sabe, e vai no lugar do id
      // para o alerta não sair mudo sobre QUEM ficou sem rastro.
      leadId: input.alvo.contactId,
      tipo: input.tipo,
      origem: `${input.origem} (sem negócio aberto para ancorar)`,
      erro: undefined,
      ...(input.requestId ? { requestId: input.requestId } : {}),
    });
    return;
  }

  const resultado = await emitLeadActivity(admin, {
    organizationId: input.orgId,
    leadId: input.alvo.leadId,
    contactId: input.alvo.contactId,
    type: input.tipo,
    sourceModule: "followup",
    sourceId: input.alvo.leadId,
    actor: input.actor,
    reason: input.reason,
    payload: input.payload,
  });
  if (!resultado.ok) {
    await registraFalhaDeAtividade(admin, {
      organizationId: input.orgId,
      leadId: input.alvo.leadId,
      tipo: input.tipo,
      origem: input.origem,
      erro: resultado.error,
      ...(input.requestId ? { requestId: input.requestId } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
// Operações de CRM
// ---------------------------------------------------------------------------

export interface DepsDoRetorno {
  sourceJobId?: string;
  admin: SupabaseClient;
  orgId: string;
  actor: Actor;
  requestId?: string;
  /** Injetável nos testes; produção usa o relógio do processo. */
  agora?: Date;
  /** Injetável nos testes; produção lê os knobs do ambiente. */
  janela?: JanelaDeRetorno;
  /** (C01) Faixa de horário de quem não é o agente (pedido da equipe). O agente usa a da versão publicada. */
  horario?: JanelaDeAtendimento | null;
}

function janelaDe(deps: DepsDoRetorno): JanelaDeRetorno {
  return deps.janela ?? resolveJanelaDeRetorno(process.env);
}

/** Quando nem o cliente nem o negócio existem, não há retorno a falar de quem. */
export type FalhaDeAlvo = Extract<ResolucaoDoAlvo, { ok: false }>;

/**
 * O `reason` NÃO REPETE O RÓTULO — descoberto olhando a tela, não o teste.
 *
 * A timeline renderiza o rótulo do tipo (`Retorno agendado`) e, embaixo, o
 * `reason`. Com o reason começando por "Retorno agendado — ", o dossiê mostrava:
 *
 *     Retorno agendado
 *     Retorno agendado — reconfirmar a proposta que o cliente pediu para pensar
 *
 * O teste passava (ele checava `toContain(motivo)`) e a leitura era burra. É a
 * diferença entre "funcionou" e "ficou bom": nenhuma asserção pega isso, só
 * abrir o dossiê pega. O padrão da casa é o de `stageChangeReason` — o rótulo
 * nomeia o QUE aconteceu, o reason conta o PORQUÊ, e eles não se repetem.
 */
function motivoLegivel(texto: string): string {
  const limpo = texto.trim();
  if (limpo === "") return "Sem motivo informado";
  return limpo.charAt(0).toUpperCase() + limpo.slice(1);
}

/**
 * Agenda o retorno e registra o acontecimento.
 *
 * Devolve o mesmo resultado da regra, acrescido do alvo resolvido — quem chamou
 * precisa saber a qual negócio a linha foi ancorada para responder ao modelo (ou
 * ao humano) sem uma segunda consulta.
 */
export async function agendaRetornoNoCrm(
  deps: DepsDoRetorno,
  ref: { leadId?: string | null; contactId?: string | null },
  input: AgendaRetornoInput,
): Promise<(ResultadoDoAgendamento & { alvo?: AlvoDoRetorno }) | FalhaDeAlvo> {
  const alvo = await resolveAlvoDoRetorno(deps.admin, deps.orgId, ref);
  if (!alvo.ok) return { ok: false, codigo: alvo.codigo };

  const agora = deps.agora ?? new Date();
  const agenteId = deps.actor.type === "ai_agent" ? deps.actor.agent_id : undefined;
  let horario: JanelaDeAtendimento | null = agenteId ? null : (deps.horario ?? null);
  let c01Callback = false;
  if (agenteId) {
    const { data: agente, error: erroAgente } = await deps.admin.from("ai_agents")
      .select("published_version_id").eq("organization_id", deps.orgId).eq("id", agenteId).maybeSingle();
    if (erroAgente) throw new Error(`retorno_agent_query_failed: ${erroAgente.message}`);
    if (!agente?.published_version_id) throw new Error("retorno_agent_unpublished");
    if (agente.published_version_id) {
      const { data: versao, error: erroVersao } = await deps.admin.from("ai_agent_versions")
        .select("followup").eq("organization_id", deps.orgId).eq("id", agente.published_version_id).maybeSingle();
      if (erroVersao) throw new Error(`retorno_version_query_failed: ${erroVersao.message}`);
      if (!versao) throw new Error("retorno_version_missing");
      c01Callback = versao.followup?.c01_callback === true;
      if (versao.followup?.callback_enabled === false) throw new Error("retorno_callback_disabled");
      if (versao?.followup?.send_window) {
        const { data: org, error: erroOrg } = await deps.admin.from("organizations").select("timezone").eq("id", deps.orgId).maybeSingle();
        if (erroOrg) throw new Error(`retorno_timezone_query_failed: ${erroOrg.message}`);
        horario = lerJanelaDeFollowup(versao.followup, org?.timezone ?? "America/Sao_Paulo");
        if (!horario) throw new Error("retorno_send_window_invalid");
      }
    }
  }
  const comercial = c01Callback ? await prepararRetornoComercialC01(getRequestPool(), {
    organizationId: deps.orgId, contactId: alvo.alvo.contactId, leadId: alvo.alvo.leadId, sourceJobId: deps.sourceJobId, agentId: agenteId,
    promisedAt: input.prometidoPara, consent: input.consentimento ?? {},
  }) : undefined;
  if (c01Callback) horario = JANELA_RETORNO_C01;
  const resultado = await agendaRetorno(
    criaRetornoDbSupabase(deps.admin),
    { agora, janela: janelaDe(deps), horario },
    { orgId: deps.orgId, contactId: alvo.alvo.contactId },
    { ...input, comercial, agenteId },
  );
  if (!resultado.ok) return { ...resultado, alvo: alvo.alvo };

  await registraAtividade(deps.admin, {
    orgId: deps.orgId,
    alvo: alvo.alvo,
    tipo: "followup_scheduled",
    actor: deps.actor,
    reason: `${resultado.substituiu ? "Horário alterado — " : ""}${motivoLegivel(input.motivo)}`,
    payload: {
      retorno_id: resultado.retorno.id,
      quando: resultado.retorno.quando,
      prometido_para: resultado.retorno.prometidoPara,
      ...(resultado.substituiu ? { horario_anterior: resultado.substituiu.prometidoPara ?? resultado.substituiu.quando } : {}),
    },
    origem: "lib/followup/retorno-crm.agendaRetornoNoCrm",
    ...(deps.requestId ? { requestId: deps.requestId } : {}),
  });

  return { ...resultado, alvo: alvo.alvo };
}

/**
 * Cancela o retorno e registra a decisão.
 *
 * ⚠️ A ATIVIDADE AQUI NÃO É ENFEITE: é ela que o agente encontra ao retomar. Sem
 * a linha, uma pessoa desmarca o retorno e o agente reagenda o mesmo retorno no
 * turno seguinte, insistindo com quem já pediu para parar.
 */
export async function cancelaRetornoNoCrm(
  deps: DepsDoRetorno,
  retornoId: string,
  input: { motivo: string },
): Promise<ResultadoDoCancelamento & { alvo?: AlvoDoRetorno }> {
  const agora = deps.agora ?? new Date();
  const resultado = await cancelaRetorno(
    criaRetornoDbSupabase(deps.admin),
    { agora },
    { orgId: deps.orgId, retornoId },
    input,
  );
  if (!resultado.ok) return resultado;

  const alvo = await resolveAlvoDoRetorno(deps.admin, deps.orgId, {
    contactId: resultado.retorno.contactId,
  });
  const alvoResolvido: AlvoDoRetorno = alvo.ok
    ? alvo.alvo
    : { contactId: resultado.retorno.contactId, leadId: null };

  await registraAtividade(deps.admin, {
    orgId: deps.orgId,
    alvo: alvoResolvido,
    tipo: "followup_cancelled",
    actor: deps.actor,
    reason: motivoLegivel(input.motivo),
    payload: {
      retorno_id: resultado.retorno.id,
      quando: resultado.retorno.quando,
    },
    origem: "lib/followup/retorno-crm.cancelaRetornoNoCrm",
    ...(deps.requestId ? { requestId: deps.requestId } : {}),
  });

  return { ...resultado, alvo: alvoResolvido };
}

export async function listaRetornosNoCrm(
  deps: DepsDoRetorno,
  ref: { leadId?: string | null; contactId?: string | null },
  opts: { limite?: number } = {},
): Promise<{ ok: true; alvo: AlvoDoRetorno; retornos: RetornoAgendado[] } | FalhaDeAlvo> {
  const alvo = await resolveAlvoDoRetorno(deps.admin, deps.orgId, ref);
  if (!alvo.ok) return { ok: false, codigo: alvo.codigo };

  const retornos = await listaRetornos(
    criaRetornoDbSupabase(deps.admin),
    { orgId: deps.orgId, contactId: alvo.alvo.contactId },
    opts,
  );
  return { ok: true, alvo: alvo.alvo, retornos };
}
