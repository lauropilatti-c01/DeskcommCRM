/**
 * GET/POST /api/v1/cron/handoff-devolucao — devolve ao agente de IA a conversa
 * que ficou com uma pessoa e passou do prazo sem nenhum sinal dela.
 *
 * ## O que faz, e o que NÃO faz
 *
 * Para cada organização que ligou o prazo em Configurações › Distribuição de
 * atendimento (`settings.routing.handoff_return_after_minutes`), varre as
 * conversas que estão com humano de forma durável — handoff formal
 * (`bot_silenced_until = 'infinity'`), `assignee_kind = 'user'` ou
 * `assigned_to_user_id` preenchido — e devolve as que passaram do prazo
 * contado do ÚLTIMO sinal humano. A regra pura (quem vence, o que fica de
 * fora, e por quê) mora em `lib/escalacao/devolucao-automatica.ts`.
 *
 * NÃO tem regra própria de devolução: cada conversa vencida passa por
 * `devolverAtendimentoAoAgente`, a MESMA função do botão da tela e da tool do
 * agente — solta as três travas, grava checkpoint, emite `ai.handoff_resolved`
 * (que retoma o follow-up pausado) e a atividade na linha do tempo. Uma
 * segunda regra aqui seria o defeito que `retomada.ts` existe para consertar.
 *
 * Organização sem o prazo ligado: nada acontece — é a IA-06 de sempre.
 *
 * ## Por que 5 em 5 minutos
 *
 * O prazo mínimo é 5 min e o piso do crond é 1; rodar a cada minuto seria 60
 * varreduras/h em toda instalação para um prazo que a maioria vai deixar em
 * 30–60 min. Cinco minutos de atraso sobre o prazo escolhido não muda nada
 * para quem está esperando há uma hora.
 *
 * Auth: mesmo contrato dos demais crons (Bearer INTERNAL_CRON_SECRET|
 * INTERNAL_SECRET, fail-closed). Audita SÓ quando devolveu algo — varredura
 * vazia não é mutação (`tests/unit/cron-audita-so-quando-ha-efeito.test.ts`).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  CASOS_QUE_SEGURAM,
  lerPrazoDeDevolucaoMinutos,
  selecionarVencidas,
  type ConversaEmHandoff,
} from "@/lib/escalacao/devolucao-automatica";
import { devolverAtendimentoAoAgente, IDADE_MAXIMA_DA_PENDENTE_MS } from "@/lib/escalacao/retomada";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { detectHumanHandoffRequest } from "@/lib/agent-engine/agent/human-handoff";
import { logger } from "@/lib/logger";
import { ehOperante } from "@/lib/organizacao/operante";
import { createAdminClient } from "@/lib/supabase/admin";
import { buscaEmLotes } from "@/lib/supabase/em-lotes";
import { autorizaCron } from "@/lib/auth/cron-auth";

export const dynamic = "force-dynamic";

/** Teto de conversas lidas por rodada; o que sobrar entra na próxima. */
const SCAN_LIMIT = 500;

/** Quem age é o produto, não uma pessoa — `emitLeadActivity` grava como sistema. */
const ATOR_DO_CRON = { type: "webhook_source", id: "cron:handoff-devolucao" } as const;

export interface DevolucaoResultado {
  organizacoes: number;
  examinadas: number;
  devolvidas: number;
  falhas: number;
}

/**
 * As organizações com prazo ligado. O filtro é feito em memória de propósito:
 * a leitura de `settings` é defensiva (jsonb livre) e `lerPrazoDeDevolucaoMinutos`
 * já rejeita valor fora da faixa — um `->>` no PostgREST repetiria a regra.
 */
async function prazosPorOrganizacao(admin: SupabaseClient): Promise<Map<string, number>> {
  const { data, error } = await admin
    .from("organizations")
    .select("id, status, settings")
    .not("settings->routing->handoff_return_after_minutes", "is", null);
  if (error) throw new Error(`organizations: ${error.message}`);
  const prazos = new Map<string, number>();
  for (const row of (data ?? []) as Array<{ id: string; status: string | null; settings: unknown }>) {
    // C01: organização parada (suspensa, arquivada) não tem a fila mexida pelo cron.
    if (!ehOperante(row.status)) continue;
    const minutos = lerPrazoDeDevolucaoMinutos(row.settings);
    if (minutos !== null) prazos.set(row.id, minutos);
  }
  return prazos;
}

/**
 * Sessões em que existe quem atenda: agente com versão publicada apontando
 * para a sessão, ou roteador ativo nela. Espelha o portão do drain
 * (`lib/agent-engine/edge/crm/drain.ts`) — devolver onde ninguém atende tira
 * a conversa da fila humana e a deixa muda.
 */
async function sessoesComAgente(
  admin: SupabaseClient,
  orgIds: string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const add = (org: string, sessao: string | null) => {
    if (!sessao) return;
    const s = out.get(org) ?? new Set<string>();
    s.add(sessao);
    out.set(org, s);
  };

  const { data: agentes, error: erroAgentes } = await admin
    .from("ai_agents")
    .select("id, organization_id, published_version_id, ai_agent_versions!ai_agents_published_version_id_fkey(channel_session_id, status)")
    .in("organization_id", orgIds)
    .is("archived_at", null)
    // C01: pausado ou assistido não responde sozinho — devolver seria "para ninguém".
    .is("paused_at", null)
    .eq("operation_mode", "automatic")
    .not("published_version_id", "is", null);
  if (erroAgentes) throw new Error(`ai_agents: ${erroAgentes.message}`);
  type Versao = { channel_session_id: string | null; status: string };
  const aptos = new Set<string>();
  // O embed por FK many-to-one volta como OBJETO em runtime, mas os tipos
  // gerados o declaram como lista — o dispatcher normaliza do mesmo jeito.
  for (const a of (agentes ?? []) as unknown as Array<{
    id: string;
    organization_id: string;
    ai_agent_versions: Versao | Versao[] | null;
  }>) {
    const v = Array.isArray(a.ai_agent_versions) ? (a.ai_agent_versions[0] ?? null) : a.ai_agent_versions;
    if (v && v.status === "published") {
      add(a.organization_id, v.channel_session_id);
      aptos.add(a.id);
    }
  }

  const { data: roteadores, error: erroRoteadores } = await admin
    .from("ai_routers")
    .select("organization_id, channel_session_id, fallback_agent_id, ai_router_members(agent_id)")
    .in("organization_id", orgIds)
    .eq("is_active", true);
  if (erroRoteadores) throw new Error(`ai_routers: ${erroRoteadores.message}`);
  for (const r of (roteadores ?? []) as Array<{
    organization_id: string;
    channel_session_id: string | null;
    fallback_agent_id: string | null;
    ai_router_members: Array<{ agent_id: string }> | null;
  }>) {
    // C01: roteador ativo sem destino apto (automático, sem pausa, publicado) é "ninguém".
    const destinos = [r.fallback_agent_id, ...(r.ai_router_members ?? []).map((m) => m.agent_id)];
    if (destinos.some((id) => id !== null && aptos.has(id))) add(r.organization_id, r.channel_session_id);
  }
  return out;
}

const DIA_MS = 24 * 60 * 60 * 1000;

/** (C01) A troca automática é uma transação `pg`; sem a URL do banco, a retomada recusa sem escrever. */
function conexaoDireta() {
  try {
    return getRequestPool();
  } catch {
    return undefined;
  }
}
/** Mensagens do lead lidas por conversa; acima disso a cobertura é incompleta e a conversa fica. */
const MENSAGENS_LIDAS = 50;

/**
 * (C01) As proteções relidas por conversa logo antes da devolução: caso aberto,
 * agente apto na sessão, mensagem do lead sem resposta para a qual a devolução não
 * pediria turno (velha demais, ou seguida de reação ou sistema) e pedido de pessoa por texto do lead desde o começo do
 * atendimento humano (ou nas últimas 24 h, o que for antes). A seleção leu casos e
 * agentes antes do laço, e o lote leva segundos.
 * shortcut: entre esta releitura e o UPDATE de `retomada.ts` sobram milissegundos
 * sem trava; fechar de vez pede a condição no próprio UPDATE, no banco.
 */
async function motivoParaSegurar(
  admin: SupabaseClient,
  c: ConversaEmHandoff,
  agora: Date,
): Promise<"caso_com_equipe" | "sessao_sem_agente" | "pendente_velha" | "pendente_sem_turno" | "pediu_pessoa" | "mensagens_demais" | null> {
  const { data: casos, error: erroCasos } = await admin
    .from("agent_cases")
    .select("id")
    .eq("organization_id", c.organization_id)
    .eq("conversation_id", c.id)
    .in("status", [...CASOS_QUE_SEGURAM])
    .limit(1);
  if (erroCasos) throw new Error(`agent_cases: ${erroCasos.message}`);
  if ((casos ?? []).length > 0) return "caso_com_equipe";

  const sessoes = (await sessoesComAgente(admin, [c.organization_id])).get(c.organization_id);
  if (!c.channel_session_id || !sessoes?.has(c.channel_session_id)) return "sessao_sem_agente";

  // C01 (09/11, Lauro): a devolução só pede turno para a última mensagem do lead, e nem
  // sempre (retomada.ts): não pede quando ela é reação ou sistema, nem quando passou de
  // IDADE_MAXIMA_DA_PENDENTE_MS. Se a última mensagem que pede resposta está sem resposta
  // nesses casos, a conversa voltaria ao agente calada e sumiria da fila da equipe: fica.
  const ultimaDoLead = async (substantiva: boolean) => {
    let q = admin
      .from("messages")
      .select("id, type, sent_at, created_at")
      .eq("organization_id", c.organization_id)
      .eq("conversation_id", c.id)
      .eq("direction", "inbound");
    if (substantiva) q = q.not("type", "in", "(reaction,system)");
    const { data, error } = await q
      .order("sent_at", { ascending: false })
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1);
    if (error) throw new Error(`messages: ${error.message}`);
    return (data ?? [])[0] as { id: string; type: string; sent_at: string | null; created_at: string } | undefined;
  };
  const ultima = await ultimaDoLead(false);
  if (ultima) {
    const semTurno = ultima.type === "reaction" || ultima.type === "system";
    const pendente = semTurno ? await ultimaDoLead(true) : ultima;
    const velha =
      pendente !== undefined &&
      agora.getTime() - Date.parse(pendente.sent_at ?? pendente.created_at) > IDADE_MAXIMA_DA_PENDENTE_MS;
    if (pendente && (semTurno || velha)) {
      const { data: respostas, error: erroResposta } = await admin
        .from("messages")
        .select("id")
        .eq("organization_id", c.organization_id)
        .eq("conversation_id", c.id)
        .eq("direction", "outbound")
        .gt("created_at", pendente.created_at)
        .limit(1);
      if (erroResposta) throw new Error(`messages: ${erroResposta.message}`);
      if ((respostas ?? []).length === 0) return semTurno ? "pendente_sem_turno" : "pendente_velha";
    }
  }

  const inicios = [c.last_handoff_at, c.assigned_at, new Date(agora.getTime() - DIA_MS).toISOString()]
    .filter((t): t is string => t !== null)
    .map((t) => new Date(t).getTime())
    .filter(Number.isFinite);
  const { data: mensagens, error: erroMensagens } = await admin
    .from("messages")
    .select("body")
    .eq("organization_id", c.organization_id)
    .eq("conversation_id", c.id)
    .eq("direction", "inbound")
    .gte("sent_at", new Date(Math.min(...inicios)).toISOString())
    .order("sent_at", { ascending: false })
    .limit(MENSAGENS_LIDAS + 1);
  if (erroMensagens) throw new Error(`messages: ${erroMensagens.message}`);
  // Mais que o lido: o pedido pode estar na que ficou de fora. Fica com a equipe.
  if ((mensagens ?? []).length > MENSAGENS_LIDAS) return "mensagens_demais";
  const pediu = ((mensagens ?? []) as Array<{ body: string | null }>).some((m) =>
    detectHumanHandoffRequest(m.body ?? ""),
  );
  return pediu ? "pediu_pessoa" : null;
}

export async function devolverHandoffsVencidos(
  admin: SupabaseClient,
  requestId: string,
  agora: Date = new Date(),
): Promise<DevolucaoResultado> {
  const prazoPorOrg = await prazosPorOrganizacao(admin);
  if (prazoPorOrg.size === 0) return { organizacoes: 0, examinadas: 0, devolvidas: 0, falhas: 0 };
  const orgIds = [...prazoPorOrg.keys()];

  const { data, error } = await admin
    .from("conversations")
    .select(
      "id, organization_id, channel_session_id, status, assignee_kind, assigned_to_user_id, assigned_at, bot_silenced_until, last_handoff_at, last_outbound_at, status_changed_at, last_handoff_reason, assigned_to_user_name, last_inbound_at, metadata",
    )
    .in("organization_id", orgIds)
    .in("status", ["open", "pending", "claimed", "ai_handling"])
    // Grupo de WhatsApp é sempre de humano: o automático nunca o atende, então
    // "devolver ao agente" tiraria o grupo da fila humana sem ninguém responder.
    .eq("is_group", false)
    .or("bot_silenced_until.eq.infinity,assignee_kind.eq.user,assigned_to_user_id.not.is.null")
    .limit(SCAN_LIMIT);
  if (error) throw new Error(`conversations: ${error.message}`);
  const conversas = (data ?? []) as ConversaEmHandoff[];

  // C01: caso aberto esperando a equipe fica com a equipe. Leitura que falha
  // derruba a rodada (500, nada devolvido): sem saber quem tem caso, não se devolve.
  const { data: casos, error: erroCasos } = await buscaEmLotes<{ conversation_id: string }>(
    conversas.map((c) => c.id),
    (lote) =>
      admin
        .from("agent_cases")
        .select("conversation_id")
        .in("organization_id", orgIds) // índice agent_cases_conv_idx começa pela organização
        .in("conversation_id", lote)
        .in("status", [...CASOS_QUE_SEGURAM]),
  );
  if (erroCasos) throw new Error(`agent_cases: ${erroCasos.message}`);

  const vencidas = selecionarVencidas(conversas, {
    prazoPorOrg,
    sessoesComAgente: await sessoesComAgente(admin, orgIds),
    conversasComCasoAberto: new Set(casos.map((k) => k.conversation_id)),
    agoraMs: agora.getTime(),
  });

  let devolvidas = 0;
  let falhas = 0;
  for (const { conversa, minutos } of vencidas) {
    let segurar: Awaited<ReturnType<typeof motivoParaSegurar>>;
    try {
      segurar = await motivoParaSegurar(admin, conversa, agora);
    } catch (err) {
      // Sem reler as proteções, não se devolve: conta como falha e segue o lote.
      falhas++;
      logger.error("[handoff-devolucao] releitura das proteções falhou", {
        conversation_id: conversa.id,
        organization_id: conversa.organization_id,
        error: err instanceof Error ? err.message : String(err),
        requestId,
      });
      continue;
    }
    if (segurar !== null) {
      logger.info("[handoff-devolucao] fica com a equipe", {
        conversation_id: conversa.id,
        organization_id: conversa.organization_id,
        motivo: segurar,
        requestId,
      });
      continue;
    }
    const r = await devolverAtendimentoAoAgente(
      {
        supabase: admin,
        organizationId: conversa.organization_id,
        actor: ATOR_DO_CRON,
        requestId,
        pool: conexaoDireta(),
      },
      {
        conversationId: conversa.id,
        origem: {
          automatica: {
            minutos,
            visto: {
              status: conversa.status,
              assignee_kind: conversa.assignee_kind,
              assigned_to_user_id: conversa.assigned_to_user_id,
              assigned_to_user_name: conversa.assigned_to_user_name ?? null,
              assigned_at: conversa.assigned_at,
              bot_silenced_until: conversa.bot_silenced_until,
              last_handoff_at: conversa.last_handoff_at,
              last_handoff_reason: conversa.last_handoff_reason ?? null,
              last_outbound_at: conversa.last_outbound_at,
              last_inbound_at: conversa.last_inbound_at ?? null,
              human_control: conversa.metadata?.c01_human_control ?? null,
            },
          },
        },
      },
    );
    if (r.ok) {
      devolvidas++;
      continue;
    }
    // `assignment_conflict` sai de QUATRO pontos de `devolverAtendimentoAoAgente`
    // e só UM deles é corrida: o UPDATE que casou 0 linhas porque alguém assumiu
    // entre a leitura e a escrita — a pessoa ganhou, e é o desfecho certo. Os
    // outros três (release que falhou, erro no UPDATE, erro ao limpar
    // `force_human`) carregam a mensagem do banco em `detalhe`; a corrida volta
    // SEM ela. O discriminador é esse, e é o próprio `retomada.ts` que o produz.
    //
    // Engolir os quatro escondia defeito real com cara de disputa benigna: a
    // rodada reportava `falhas: 0` sem auditar nada enquanto o banco recusava
    // a devolução.
    if (r.erro === "assignment_conflict" && r.detalhe === undefined) continue;
    // Recusa ESPERADA, não falha (issue 2379): o contato está marcado "sempre
    // atendimento humano" (`contacts.ai_opt_out`) e é exatamente isto que a
    // devolução automática não pode desfazer. Contar como `falhas` faria o
    // cron reclamar a cada tick para sempre sobre um estado que a operação
    // pediu; não registrar nada esconderia a recusa — então ela vira linha de
    // log próprio e o shape do retorno fica igual.
    if (r.erro === "contato_sempre_humano") {
      logger.info("[handoff-devolucao] devolução recusada: contato é sempre atendimento humano", {
        conversation_id: conversa.id,
        organization_id: conversa.organization_id,
        requestId,
      });
      continue;
    }
    falhas++;
    logger.error("[handoff-devolucao] devolução falhou", {
      conversation_id: conversa.id,
      organization_id: conversa.organization_id,
      erro: r.erro,
      detalhe: r.detalhe,
      requestId,
    });
  }

  return { organizacoes: prazoPorOrg.size, examinadas: conversas.length, devolvidas, falhas };
}

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();

  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  let resultado: DevolucaoResultado;
  try {
    resultado = await devolverHandoffsVencidos(createAdminClient(), requestId);
  } catch (err) {
    logger.error("[handoff-devolucao] varredura falhou", {
      error: err instanceof Error ? err.message : String(err),
      requestId,
    });
    return fail("internal_error", "Failed to scan conversations.", 500, { requestId });
  }

  // Cada devolução já audita por conversa (`ai.reactivated_by_agent`, dentro da
  // função compartilhada). A linha da rodada existe para dizer que foi o prazo,
  // e só quando houve rodada com efeito.
  if (resultado.devolvidas > 0 || resultado.falhas > 0) {
    void audit({
      action: "conversation.handoff_auto_return_run",
      organizationId: null,
      bypassedRls: true,
      metadata: { ...resultado },
      requestId,
    });
  }

  return ok(resultado, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
