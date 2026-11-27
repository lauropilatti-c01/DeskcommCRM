/**
 * (C01, c01.38) Controle e Pagamento: leitura do banco, ligar/desligar, rearme e estado para a tela.
 * As regras moram em `c01-controle-pagamento.ts`. Sem migração: o estado "ligado" é a marca em
 * `conversations.metadata`, e cada ciclo é uma inscrição comum do motor de fluxos.
 *
 * Um acompanhamento vivo por contato (`idx_followup_enrollments_one_live`): Controle e Pagamento
 * não convivem na mesma conversa (um de cada vez, sem troca automática), e nenhum dos dois toma a
 * vaga de outro fluxo vivo. A retomada das 10h/16h pula conversa com pessoa atribuída e contato com
 * acompanhamento vivo, então não disputa com eles.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import type { Queryable } from "@/lib/agent-engine/queue/queue";
import { beginServiceAtOrigin } from "@/lib/atendimento/origem";
import { sqlNaoContatar } from "@/lib/contacts/nao-contatar";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

import type { ConfigAcompanhamento, DecisaoAcompanhamento } from "./c01-acompanhamento";
import {
  avaliarC01CP,
  CHAVE_DA_MARCA,
  concluirComCompraC01CP,
  deveRearmarControle,
  donaLiberaC01CP,
  equipeDeveResposta,
  lerMarcaC01CP,
  PARAMETROS_C01_CP,
  posicaoDoToqueC01CP,
  restricaoDoContatoC01CP,
  type CompraC01CP,
  type ContatoC01CP,
  type FatosC01CP,
  type MarcaC01CP,
  type TipoC01CP,
} from "./c01-controle-pagamento";
import { enrollFollowupFlow } from "./enroll";
import { leitorDeCompraDaEquipe, type LeitorDeCompra } from "./retorno-da-equipe";

const VIVOS = ["active", "waiting_reply", "paused_handoff", "paused_manual"];
const NOME: Record<TipoC01CP, string> = { controle: "Controle", pagamento: "Pagamento" };

/** Última mensagem de PESSOA da equipe com recibo do canal (as do motor não contam: sem ciclo sem fim). */
const ULTIMA_DA_EQUIPE = `(select max(coalesce(m.sent_at, m.created_at)) from messages m
   where m.organization_id = cv.organization_id and m.conversation_id = cv.id
     and m.direction = 'outbound' and m.sent_via = 'user'
     and m.external_id is not null and m.status in ('sent','delivered','read'))`;
// (C01, -c01.39) Com a etiqueta "não chamar" (contato ou negócio): nas três leituras do contato.
const CONTATO = `c.is_blocked, c.ai_opt_out, c.force_human, c.is_anonymized, c.is_personal, c.is_merged_into,
  ${sqlNaoContatar("c")} as nao_contatar`;
const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

type Escopo = { organizationId: string; contactId: string; enrollmentId: string };

export async function lerFatosC01CP(
  db: Queryable,
  tipo: TipoC01CP,
  scope: Escopo,
): Promise<(FatosC01CP & { negocio: { leadId: string; status: string | null; produtoChave: string | null } | null }) | null> {
  const row = (
    await db.query(
      `/* c01:controle-pagamento:fatos */ select e.started_at, e.current_node_id, v.graph->'nodes' as nodes, v.graph->'edges' as edges,
         cv.status as conversa_status, cv.assignee_kind, cv.assigned_to_user_id, cv.metadata->$4 as marca,
         cv.last_inbound_at, ${ULTIMA_DA_EQUIPE} as ultima_da_equipe, ${CONTATO},
         l.id as lead_id, l.status as lead_status, l.custom_fields->>'produto_chave' as produto_chave
       from followup_enrollments e
       join followup_flow_versions v on v.organization_id = e.organization_id and v.id = e.version_id
       join conversations cv on cv.organization_id = e.organization_id and cv.id = e.conversation_id and cv.contact_id = e.contact_id
       join contacts c on c.organization_id = e.organization_id and c.id = e.contact_id
       left join lateral (select id, status, custom_fields from crm_leads
          where organization_id = e.organization_id and contact_id = e.contact_id order by updated_at desc limit 1) l on true
      where e.organization_id = $1 and e.id = $2 and e.contact_id = $3`,
      [scope.organizationId, scope.enrollmentId, scope.contactId, CHAVE_DA_MARCA[tipo]],
    )
  ).rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const nodes = Array.isArray(row.nodes) ? (row.nodes as Array<{ id?: string; type?: string; config?: { mode?: string } }>) : [];
  const node = nodes.find((n) => n.id === row.current_node_id);
  const passo: FatosC01CP["passo"] =
    node?.type === "end" ? "fim" : node?.type === "action" && (node.config?.mode === "text" || node.config?.mode === "template") ? node.config.mode : "outro";
  const toques = (
    await db.query(
      `/* c01:controle-pagamento:toques */ select ev.node_id, min(ev.created_at) as tentado_em,
         bool_and(m.id is not null and m.external_id is not null and m.status in ('sent','delivered','read')) as confirmado,
         bool_or(m.status = 'failed') as falhou, max(coalesce(m.sent_at, m.created_at)) as enviado_em
       from followup_enrollment_events ev
       left join messages m on m.organization_id = ev.organization_id and m.id = (ev.payload->>'message_id')::uuid
      where ev.organization_id = $1 and ev.enrollment_id = $2 and ev.event_type = 'c01_envio_iniciado'
        and ev.node_id is distinct from $3
      group by ev.node_id order by min(ev.created_at)`,
      [scope.organizationId, scope.enrollmentId, row.current_node_id],
    )
  ).rows as Array<{ confirmado: boolean | null; falhou: boolean | null; enviado_em: unknown }>;
  return {
    tipo,
    enrollmentId: scope.enrollmentId,
    marca: lerMarcaC01CP(row.marca),
    conversa: {
      status: (row.conversa_status as string | null) ?? null,
      assignee_kind: (row.assignee_kind as string | null) ?? null,
      assigned_to_user_id: (row.assigned_to_user_id as string | null) ?? null,
    },
    contato: row as unknown as ContatoC01CP,
    inicio: iso(row.started_at) ?? "",
    ultimaDoCliente: iso(row.last_inbound_at),
    ultimaDaEquipe: iso(row.ultima_da_equipe),
    passo,
    toques: toques.map((t) => ({ enviadoEm: iso(t.enviado_em), confirmado: t.confirmado === true, falhou: t.falhou === true })),
    posicao: posicaoDoToqueC01CP(row.nodes, row.edges, row.current_node_id),
    negocio:
      typeof row.lead_id === "string"
        ? {
            leadId: row.lead_id,
            status: (row.lead_status as string | null) ?? null,
            produtoChave: typeof row.produto_chave === "string" && row.produto_chave ? row.produto_chave : null,
          }
        : null,
  };
}

/**
 * A decisão do motor para Controle/Pagamento: a mesma na escolha do passo e no corte do envio
 * (sob a trava do contato). Compras só são lidas quando o toque venceu e tudo o mais permite.
 */
export async function decidirC01CP(
  config: ConfigAcompanhamento,
  scope: Escopo,
  now: Date,
  deps: { db: Queryable; signal?: AbortSignal; compra?: LeitorDeCompra },
): Promise<DecisaoAcompanhamento> {
  const tipo = config.kind as TipoC01CP;
  if (!config.activated_at) return { kind: "cancel", reason: "ativacao_pendente" };
  const fatos = await lerFatosC01CP(deps.db, tipo, scope);
  if (!fatos) return { kind: "cancel", reason: "inscricao_indisponivel" };
  const etapa = avaliarC01CP(fatos, now);
  if (etapa.kind !== "conferir_compra") return etapa;
  let compra: CompraC01CP;
  if (!fatos.negocio) compra = "sem_negocio";
  else if (fatos.negocio.status === "won") compra = "ganho";
  else {
    // A mesma consulta de compra do retorno pedido pela equipe (c01.35): com o produto da oferta, ou sem oferta.
    const ler =
      deps.compra ??
      leitorDeCompraDaEquipe(deps.db, scope.organizationId, scope.contactId, deps.signal ?? AbortSignal.timeout(10_000));
    try {
      compra = await ler({ leadId: fatos.negocio.leadId, productKey: fatos.negocio.produtoChave, now });
    } catch (error) {
      logger.warn("c01 controle/pagamento: compra indisponível", { error: String(error) });
      compra = { status: "indisponivel", complete: false };
    }
  }
  return concluirComCompraC01CP(etapa, compra, now);
}

/** A liberação estreita do envio em conversa assumida: só a inscrição da dona atual, só estes fluxos. */
export async function donaNoComandoC01(
  db: Queryable,
  alvo: { organizationId: string; enrollmentId: string },
): Promise<boolean> {
  const row = (
    await db.query(
      `/* c01:controle-pagamento:dona */ select k.tipo, cv.metadata->(case k.tipo when 'controle' then 'c01_controle' else 'c01_pagamento' end) as marca,
         cv.assignee_kind, cv.assigned_to_user_id, ${CONTATO}
       from followup_enrollments e
       join followup_flow_versions v on v.organization_id = e.organization_id and v.id = e.version_id
       cross join lateral (select v.graph->'settings'->'c01_acompanhamento'->>'kind' as tipo) k
       join conversations cv on cv.organization_id = e.organization_id and cv.id = e.conversation_id and cv.contact_id = e.contact_id
       join contacts c on c.organization_id = e.organization_id and c.id = e.contact_id
      where e.organization_id = $1 and e.id = $2 and e.status in ('active','waiting_reply')
        and k.tipo in ('controle','pagamento')`,
      [alvo.organizationId, alvo.enrollmentId],
    )
  ).rows[0] as (Parameters<typeof donaLiberaC01CP>[0]) | undefined;
  return !!row && donaLiberaC01CP(row, alvo.enrollmentId);
}

export type FluxoC01CP = { ok: true; pointerId: string; nome: string } | { ok: false; motivo: string };

/** O fluxo publicado que declara este tipo. Sem fluxo válido, a tela mostra o motivo e não liga. */
export async function localizarFluxoC01CP(db: Queryable, organizationId: string, tipo: TipoC01CP): Promise<FluxoC01CP> {
  const rows = (
    await db.query(
      `/* c01:controle-pagamento:fluxo */ select p.id, p.name, p.trigger_config, v.graph
         from followup_flow_pointers p
         join followup_flow_versions v on v.organization_id = p.organization_id and v.id = p.active_version_id
        where p.organization_id = $1 and p.status = 'active'
          and v.graph->'settings'->'c01_acompanhamento'->>'kind' = $2`,
      [organizationId, tipo],
    )
  ).rows as Array<{ id: string; name: string; trigger_config: unknown; graph: unknown }>;
  return conferirFluxoC01CP(tipo, rows);
}

const TEXTOS_DO_FLUXO = {
    controle: {
      nenhum: "Nenhum fluxo de Controle publicado. A configuração vem antes de ligar.",
      varios: "Há mais de um fluxo de Controle publicado. Deixe só um.",
      aprovacao: "O fluxo de Controle está publicado sem a data de ativação aprovada.",
      gatilho: "O fluxo de Controle precisa começar pelo gatilho manual e parar quando o cliente responde.",
      passos: "O fluxo de Controle só pode ter mensagens de texto fixo ou modelo aprovado.",
      quantidade: "O fluxo de Controle precisa ter exatamente 2 mensagens.",
    },
    pagamento: {
      nenhum: "Nenhum fluxo de Pagamento publicado. A configuração vem antes de ligar.",
      varios: "Há mais de um fluxo de Pagamento publicado. Deixe só um.",
      aprovacao: "O fluxo de Pagamento está publicado sem a data de ativação aprovada.",
      gatilho: "O fluxo de Pagamento precisa começar pelo gatilho manual e parar quando o cliente responde.",
      passos: "O fluxo de Pagamento só pode ter mensagens de texto fixo ou modelo aprovado.",
      quantidade: "O fluxo de Pagamento precisa ter de 1 a 4 mensagens.",
    },
} as const;

/** A forma que o motor sabe cumprir: gatilho manual que para na resposta, só texto fixo ou modelo, um nó por toque. */
export function formaDoFluxoC01CP(tipo: TipoC01CP, triggerConfig: unknown, nodesRaw: unknown): string | null {
  const textos = TEXTOS_DO_FLUXO[tipo];
  const t = (triggerConfig ?? {}) as { kind?: unknown; cancel_on_reply?: unknown };
  if (t.kind !== "manual" || t.cancel_on_reply !== true) return textos.gatilho;
  const nodes = (Array.isArray(nodesRaw) ? nodesRaw : []) as Array<{ type?: string; config?: { mode?: string } }>;
  if (nodes.some((n) => !["trigger", "action", "end"].includes(String(n.type))) ||
      nodes.some((n) => n.type === "action" && n.config?.mode !== "text" && n.config?.mode !== "template"))
    return textos.passos;
  const acoes = nodes.filter((n) => n.type === "action").length;
  // Pagamento aceita menos mensagens que esperas (c01.39): o fluxo de 2 segue valendo até ganhar as novas.
  const cabe = tipo === "controle" ? acoes === PARAMETROS_C01_CP.controle.toques : acoes >= 1 && acoes <= PARAMETROS_C01_CP.pagamento.esperasMin.length;
  if (!cabe) return textos.quantidade;
  return null;
}

export function conferirFluxoC01CP(
  tipo: TipoC01CP,
  rows: Array<{ id: string; name: string; trigger_config: unknown; graph: unknown }>,
): FluxoC01CP {
  const textos = TEXTOS_DO_FLUXO[tipo];
  if (rows.length === 0) return { ok: false, motivo: textos.nenhum };
  if (rows.length > 1) return { ok: false, motivo: textos.varios };
  const { id, name, trigger_config, graph } = rows[0]!;
  const g = (graph ?? {}) as { settings?: { c01_acompanhamento?: { activated_at?: unknown } }; nodes?: unknown };
  if (!g.settings?.c01_acompanhamento?.activated_at) return { ok: false, motivo: textos.aprovacao };
  const forma = formaDoFluxoC01CP(tipo, trigger_config, g.nodes);
  return forma ? { ok: false, motivo: forma } : { ok: true, pointerId: id, nome: name };
}

type ConversaC01CP = {
  contact_id: string;
  channel_session_id: string | null;
  status: string | null;
  assignee_kind: string | null;
  assigned_to_user_id: string | null;
  last_inbound_at: string | null;
  ultima_da_equipe: string | null;
  controle: MarcaC01CP | null;
  pagamento: MarcaC01CP | null;
  vivas: Array<{ id: string; pointer_id: string; nome: string; status: string; next_eval_at: string | null; last_error: string | null }>;
  contato: ContatoC01CP;
};

async function lerConversa(db: Queryable, organizationId: string, conversationId: string): Promise<ConversaC01CP | null> {
  const row = (
    await db.query(
      `/* c01:controle-pagamento:conversa */ select cv.contact_id, cv.channel_session_id, cv.status, cv.assignee_kind,
         cv.assigned_to_user_id, cv.last_inbound_at, ${ULTIMA_DA_EQUIPE} as ultima_da_equipe,
         cv.metadata->'c01_controle' as controle, cv.metadata->'c01_pagamento' as pagamento, ${CONTATO},
         coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'pointer_id', e.pointer_id, 'nome', p.name,
             'status', e.status, 'next_eval_at', e.next_eval_at, 'last_error', e.last_error))
           from followup_enrollments e join followup_flow_pointers p on p.organization_id = e.organization_id and p.id = e.pointer_id
          where e.organization_id = cv.organization_id and e.contact_id = cv.contact_id
            and e.status in ('active','waiting_reply','paused_handoff','paused_manual')), '[]'::jsonb) as vivas
       from conversations cv join contacts c on c.organization_id = cv.organization_id and c.id = cv.contact_id
      where cv.organization_id = $1 and cv.id = $2`,
      [organizationId, conversationId],
    )
  ).rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    contact_id: row.contact_id as string,
    channel_session_id: (row.channel_session_id as string | null) ?? null,
    status: (row.status as string | null) ?? null,
    assignee_kind: (row.assignee_kind as string | null) ?? null,
    assigned_to_user_id: (row.assigned_to_user_id as string | null) ?? null,
    last_inbound_at: iso(row.last_inbound_at),
    ultima_da_equipe: iso(row.ultima_da_equipe),
    controle: lerMarcaC01CP(row.controle),
    pagamento: lerMarcaC01CP(row.pagamento),
    vivas: Array.isArray(row.vivas) ? (row.vivas as ConversaC01CP["vivas"]) : [],
    contato: row as unknown as ContatoC01CP,
  };
}

/** Ligado de fato: o Controle vale pela marca (rearma); o Pagamento, só com a inscrição dele viva. */
function ligado(conv: ConversaC01CP, tipo: TipoC01CP): boolean {
  const marca = conv[tipo];
  if (!marca) return false;
  return tipo === "controle" || conv.vivas.some((e) => e.id === marca.enrollment_id);
}

async function gravarMarca(db: Queryable, organizationId: string, conversationId: string, tipo: TipoC01CP, marca: MarcaC01CP, anterior: string | null) {
  const r = await db.query(
    `/* c01:controle-pagamento:marca */ update conversations
        set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb)
      where organization_id = $1 and id = $2 and assignee_kind = 'user' and assigned_to_user_id = $5
        and ($6::text is null and metadata->$3 is null or metadata->$3->>'ligado_em' = $6)`,
    [organizationId, conversationId, CHAVE_DA_MARCA[tipo], JSON.stringify(marca), marca.ligado_por_user_id, anterior],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Cancela uma inscrição viva (só ela): os envios futuros daquela sequência. Mensagem entregue não volta. */
async function cancelarInscricao(db: Queryable, organizationId: string, enrollmentId: string, motivo: "manual" | "cancel_on_reply", payload: Record<string, unknown>, now: Date) {
  const r = await db.query(
    `/* c01:controle-pagamento:cancelar */ with alvo as (
        update followup_enrollments set status = 'cancelled', cancel_reason = $3, next_eval_at = null,
               claimed_until = null, outcome = $6, completed_at = $4, updated_at = $4
         where organization_id = $1 and id = $2 and status in ('active','waiting_reply','paused_handoff','paused_manual')
        returning id, current_node_id)
      insert into followup_enrollment_events (organization_id, enrollment_id, node_id, event_type, payload)
      select $1, id, current_node_id, $7, $5::jsonb from alvo`,
    [organizationId, enrollmentId, motivo, now.toISOString(), JSON.stringify(payload), motivo === "manual" ? null : "replied",
      motivo === "manual" ? "cancelled_manual" : "reactivity_replied"],
  );
  return (r.rowCount ?? 0) > 0;
}

async function inscrever(
  deps: { db: Queryable; admin: SupabaseClient },
  input: { organizationId: string; conversationId: string; conv: ConversaC01CP; pointerId: string; tipo: TipoC01CP; userId: string; requestId: string },
) {
  try {
    const r = await enrollFollowupFlow(deps.admin, {
      organizationId: input.organizationId,
      pointerId: input.pointerId,
      contactId: input.conv.contact_id,
      actorUserId: input.userId,
      requestId: input.requestId,
      c01Manual: input.tipo,
      // O ciclo nasce NESTA conversa: se o atendimento atual do contato é outro, não inscreve.
      resolveServiceBoundary: async () => {
        const b = await beginServiceAtOrigin(deps.admin, input.organizationId, input.conv.contact_id, input.conv.channel_session_id ?? undefined);
        if (b.conversation_id !== input.conversationId) throw new Error("c01_cp_conversa_nao_e_a_atual");
        return b;
      },
    });
    if (!r.ok && r.code === "conflict")
      return { ok: false as const, code: "c01_outro_acompanhamento", status: 409, message: "Outro acompanhamento já está ativo para este contato." };
    return r;
  } catch (error) {
    if (error instanceof Error && error.message === "c01_cp_conversa_nao_e_a_atual")
      return { ok: false as const, code: "c01_conversa_nao_e_a_atual", status: 409, message: "Esta conversa não é o atendimento atual do contato." };
    throw error;
  }
}

export type ResultadoC01CP =
  | { ok: true; situacao: "ligado" | "aguarda_resposta" | "ja_estava" | "desligado" }
  | { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> };

const recusa = (status: number, code: string, message: string, details?: Record<string, unknown>): ResultadoC01CP => ({ ok: false, status, code, message, details });

/** O que impede ESTA pessoa de ligar agora (o mesmo texto vai para o botão desabilitado). */
function impedimento(conv: ConversaC01CP, tipo: TipoC01CP, userId: string, fluxo: FluxoC01CP): ResultadoC01CP | null {
  if (!fluxo.ok) return recusa(422, "c01_fluxo_indisponivel", fluxo.motivo);
  if (conv.assignee_kind !== "user" || conv.assigned_to_user_id !== userId)
    return recusa(409, "c01_nao_e_a_dona", "Assuma a conversa para ligar.");
  const restricao = restricaoDoContatoC01CP(conv.contato);
  if (restricao === "trava_de_passagem")
    return recusa(409, "c01_contato_restrito", "A conversa está com a trava de passagem para pessoa: o envio automático fica bloqueado enquanto ela existir.");
  if (restricao === "nao_contatar")
    return recusa(409, "c01_nao_contatar", "Etiqueta não chamar: o envio automático fica desligado nesta conversa.");
  if (restricao) return recusa(409, "c01_contato_restrito", "O contato não pode receber envio automático.");
  if (["closed", "resolved", "archived"].includes(String(conv.status)))
    return recusa(409, "c01_conversa_encerrada", "A conversa está encerrada.");
  const outro: TipoC01CP = tipo === "controle" ? "pagamento" : "controle";
  if (ligado(conv, outro))
    return recusa(409, "c01_outro_ligado", outro === "pagamento"
      ? "O Pagamento está ligado nesta conversa. Desligue-o antes de ligar o Controle."
      : "O Controle está ligado nesta conversa. Desligue-o antes de ligar o Pagamento.");
  if (tipo === "pagamento" && equipeDeveResposta(conv.last_inbound_at, conv.ultima_da_equipe))
    return recusa(409, "c01_equipe_deve_resposta", "Envie o link ao cliente antes de ligar o Pagamento.");
  const alheia = conv.vivas.find((e) => e.id !== conv[tipo]?.enrollment_id);
  if (alheia)
    return recusa(409, "c01_outro_acompanhamento", "Outro acompanhamento já está ativo para este contato.", { fluxo: alheia.nome });
  return null;
}

export async function ligarC01CP(
  deps: { db: Queryable; admin: SupabaseClient },
  input: { organizationId: string; conversationId: string; userId: string; tipo: TipoC01CP; requestId: string; now: Date },
): Promise<ResultadoC01CP> {
  const { db } = deps;
  const { organizationId, conversationId, userId, tipo, now } = input;
  const conv = await lerConversa(db, organizationId, conversationId);
  if (!conv) return recusa(404, "not_found", "Conversa não encontrada.");
  if (ligado(conv, tipo)) return { ok: true, situacao: "ja_estava" };
  const fluxo = await localizarFluxoC01CP(db, organizationId, tipo);
  const barrado = impedimento(conv, tipo, userId, fluxo);
  if (barrado) return barrado;
  if (!fluxo.ok) return recusa(422, "c01_fluxo_indisponivel", fluxo.motivo);
  const base = { ligado_por_user_id: userId, ligado_em: now.toISOString(), pointer_id: fluxo.pointerId };
  // Controle ligado com o cliente esperando resposta: arma na próxima resposta da vendedora.
  if (tipo === "controle" && equipeDeveResposta(conv.last_inbound_at, conv.ultima_da_equipe)) {
    const gravou = await gravarMarca(db, organizationId, conversationId, tipo, { ...base, enrollment_id: null, ciclo_em: null }, conv.controle?.ligado_em ?? null);
    return gravou ? { ok: true, situacao: "aguarda_resposta" } : recusa(409, "c01_nao_e_a_dona", "Assuma a conversa para ligar.");
  }
  const r = await inscrever(deps, { organizationId, conversationId, conv, pointerId: fluxo.pointerId, tipo, userId, requestId: input.requestId });
  if (!r.ok) return recusa(r.status, r.code, r.message);
  const id = String(r.enrollment.id);
  const gravou = await gravarMarca(db, organizationId, conversationId, tipo, { ...base, enrollment_id: id, ciclo_em: now.toISOString() }, conv[tipo]?.ligado_em ?? null);
  if (!gravou) {
    await cancelarInscricao(db, organizationId, id, "manual", { actor_user_id: userId, c01: tipo, motivo: "conversa_mudou_de_mao" }, now);
    return recusa(409, "c01_nao_e_a_dona", "Assuma a conversa para ligar.");
  }
  return { ok: true, situacao: "ligado" };
}

/** Desligar: qualquer pessoa da equipe com acesso à conversa. Cancela só a inscrição desta marca. */
export async function desligarC01CP(
  db: Queryable,
  input: { organizationId: string; conversationId: string; userId: string; tipo: TipoC01CP; now: Date },
): Promise<ResultadoC01CP> {
  const { organizationId, conversationId, userId, tipo, now } = input;
  const conv = await lerConversa(db, organizationId, conversationId);
  if (!conv) return recusa(404, "not_found", "Conversa não encontrada.");
  const marca = conv[tipo];
  if (!marca) return { ok: true, situacao: "desligado" };
  if (marca.enrollment_id)
    await cancelarInscricao(db, organizationId, marca.enrollment_id, "manual", { actor_user_id: userId, c01: tipo }, now);
  await db.query(
    `/* c01:controle-pagamento:tirar-marca */ update conversations set metadata = metadata - $3
      where organization_id = $1 and id = $2 and metadata->$3->>'ligado_em' = $4`,
    [organizationId, conversationId, CHAVE_DA_MARCA[tipo], marca.ligado_em],
  );
  return { ok: true, situacao: "desligado" };
}

/**
 * Depois de uma resposta de PESSOA na conversa (`_handler.ts` de mensagens): com o Controle ligado
 * por ela e o cliente tendo escrito depois do ciclo anterior, abre um ciclo novo. O ciclo anterior,
 * se ainda vivo, é desta mesma marca e o cliente já respondeu: termina como resposta.
 */
export async function rearmarControleC01(
  deps: { db: Queryable; admin: SupabaseClient },
  input: { organizationId: string; conversationId: string; userId: string; requestId: string; now: Date },
): Promise<"nada" | "rearmado" | "ocupado" | "fluxo_indisponivel"> {
  const { db } = deps;
  const { organizationId, conversationId, userId, now } = input;
  const conv = await lerConversa(db, organizationId, conversationId);
  if (!conv || !deveRearmarControle(conv.controle, conv, userId)) return "nada";
  // Encerrada (inclusive logo depois desta resposta): o ciclo novo reabriria a conversa pela fronteira.
  if (["closed", "resolved", "archived"].includes(String(conv.status))) return "nada";
  const marca = conv.controle!;
  const fluxo = await localizarFluxoC01CP(db, organizationId, "controle");
  if (!fluxo.ok) return "fluxo_indisponivel";
  if (restricaoDoContatoC01CP(conv.contato) || ligado(conv, "pagamento")) return "ocupado";
  if (marca.enrollment_id && conv.vivas.some((e) => e.id === marca.enrollment_id))
    await cancelarInscricao(db, organizationId, marca.enrollment_id, "cancel_on_reply", { reason: "cancel_on_reply", c01: "controle" }, now);
  const r = await inscrever(deps, { organizationId, conversationId, conv, pointerId: fluxo.pointerId, tipo: "controle", userId, requestId: input.requestId });
  if (!r.ok) return "ocupado";
  const id = String(r.enrollment.id);
  const gravou = await gravarMarca(db, organizationId, conversationId, "controle",
    { ...marca, pointer_id: fluxo.pointerId, enrollment_id: id, ciclo_em: now.toISOString() }, marca.ligado_em);
  if (!gravou) {
    await cancelarInscricao(db, organizationId, id, "manual", { c01: "controle", motivo: "desligado_ou_mudou_de_mao" }, now);
    return "nada";
  }
  return "rearmado";
}

/** O gancho do envio de PESSOA: nunca derruba nem atrasa a mensagem; falha vira log. */
export async function rearmarControleDepoisDaResposta(input: { organizationId: string; conversationId: string; userId: string; requestId: string }): Promise<void> {
  try {
    const db = getRequestPool();
    // Leitura barata primeiro: quase toda resposta é em conversa sem Controle.
    const tem = await db.query(
      `/* c01:controle-pagamento:tem */ select 1 from conversations where organization_id = $1 and id = $2 and metadata ? 'c01_controle'`,
      [input.organizationId, input.conversationId],
    );
    if (!tem.rows.length) return;
    const r = await rearmarControleC01({ db, admin: createAdminClient() }, { ...input, now: new Date() });
    if (r !== "nada") logger.info("c01 controle: resposta da equipe", { conversation_id: input.conversationId, resultado: r });
  } catch (error) {
    logger.warn("c01 controle: rearme falhou", { conversation_id: input.conversationId, error: String(error) });
  }
}

export interface EstadoC01CP {
  tipo: TipoC01CP;
  nome: string;
  ligado: boolean;
  /** Controle ligado sem ciclo vivo: arma na próxima resposta da equipe depois do cliente. */
  aguardaResposta: boolean;
  podeLigar: boolean;
  motivo: string | null;
  detalhe: Record<string, unknown> | null;
  /** Próximo envio previsto (horário do motor), quando há ciclo vivo esperando o horário. */
  proximoEnvio: string | null;
  ultimoMotivo: string | null;
}

export async function estadoC01CP(
  db: Queryable,
  input: { organizationId: string; conversationId: string; userId: string },
): Promise<EstadoC01CP[] | null> {
  const conv = await lerConversa(db, input.organizationId, input.conversationId);
  if (!conv) return null;
  const tipos: TipoC01CP[] = ["controle", "pagamento"];
  return Promise.all(
    tipos.map(async (tipo) => {
      const esta = ligado(conv, tipo);
      const viva = conv.vivas.find((e) => e.id === conv[tipo]?.enrollment_id) ?? null;
      const barrado = esta ? null : impedimento(conv, tipo, input.userId, await localizarFluxoC01CP(db, input.organizationId, tipo));
      return {
        tipo,
        nome: NOME[tipo],
        ligado: esta,
        aguardaResposta: esta && !viva,
        podeLigar: !esta && barrado === null,
        motivo: barrado && !barrado.ok ? barrado.message : null,
        detalhe: barrado && !barrado.ok ? (barrado.details ?? null) : null,
        proximoEnvio: viva?.status === "active" ? viva.next_eval_at : null,
        ultimoMotivo: viva?.last_error ?? null,
      };
    }),
  );
}
