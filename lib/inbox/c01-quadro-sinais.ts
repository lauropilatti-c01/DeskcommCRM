/**
 * C01 — o que o quadro da Inbox lê além da lista, para a página que a lista já trouxe.
 *
 * Três consultas em lote (uma por tabela, nunca uma por conversa), todas com o
 * filtro de organização e sobre o MESMO client da lista: a RLS de quem pede vale
 * aqui também, e um negócio que a pessoa não pode ver não dá etapa ao cartão.
 *
 *   - o negócio do contato no funil Vendas Petrobras (etapa, etiquetas e o campo
 *     `retorno_combinado`, o dia que o cliente escolheu);
 *   - os retornos vivos (`cron_jobs` de `followup_turn`, a mesma leitura do
 *     catálogo de operações, `lib/comercial-operacoes/consultas.ts`);
 *   - os acompanhamentos ativos (`followup_enrollments`), com o tipo da versão do
 *     fluxo (`settings.c01_acompanhamento.kind`, a mesma marca do runtime do
 *     Controle e Pagamento) no mesmo pedido.
 *
 * Falhou uma leitura? A lista sai sem `c01_quadro` e o quadro avisa. O quadro
 * nunca derruba a lista.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { resolveActiveLeadForContact } from "@/lib/leads/active-lead";
import type { Conversation } from "@/lib/types/messaging";

import { FUNIS_DO_QUADRO, type SinaisDoNegocio } from "./c01-quadro";

interface Negocio {
  id: string;
  organization_id: string;
  pipeline_id: string;
  contact_id: string;
  status: "open" | "won" | "lost";
  last_activity_at: string | null;
  created_at: string;
  tags: string[] | null;
  retorno: string | null;
  crm_stages: { name: string } | { name: string }[] | null;
}

interface Acompanhamento {
  contact_id: string;
  conversation_id: string | null;
  followup_flow_versions: { tipo: string | null } | { tipo: string | null }[] | null;
}

const tipoDaVersao = (a: Acompanhamento) =>
  (Array.isArray(a.followup_flow_versions) ? a.followup_flow_versions[0] : a.followup_flow_versions)?.tipo ?? null;

const atividade = (n: Negocio) => Date.parse(n.last_activity_at ?? n.created_at) || 0;

/** O negócio em jogo: o aberto (regra de `resolveActiveLeadForContact`); sem aberto, o fechado mais recente. */
function negocioDoContato(lista: Negocio[]): Negocio | null {
  const r = resolveActiveLeadForContact(lista);
  if (r.routed) return lista.find((n) => n.id === r.leadId) ?? null;
  // Dois abertos empatados: não adivinha (mesma doutrina do resolvedor).
  if (r.reason === "ambiguous_open_leads") return null;
  return [...lista].sort((a, b) => atividade(b) - atividade(a))[0] ?? null;
}

function agrupar<T extends { contact_id: string }>(linhas: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const l of linhas) m.set(l.contact_id, [...(m.get(l.contact_id) ?? []), l]);
  return m;
}

export async function comSinaisDoQuadro<T extends Conversation>(
  sb: SupabaseClient,
  orgId: string,
  conversas: T[],
): Promise<T[]> {
  const contatos = [...new Set(conversas.map((c) => c.contact_id).filter(Boolean))];
  if (contatos.length === 0) return conversas;

  const [negocios, acompanhamentos, retornos] = await Promise.all([
    sb
      .from("crm_leads")
      .select(
        "id, organization_id, pipeline_id, contact_id, status, last_activity_at, created_at, tags, retorno:custom_fields->>retorno_combinado, crm_pipelines!inner(name), crm_stages!crm_leads_stage_id_fkey(name)",
      )
      .eq("organization_id", orgId)
      .in("contact_id", contatos)
      .in("crm_pipelines.name", [...FUNIS_DO_QUADRO])
      .eq("crm_pipelines.is_archived", false),
    sb
      .from("followup_enrollments")
      // (C01, -c01.39) O tipo vem da versão da inscrição, no mesmo pedido: só `pagamento` vai para a coluna.
      .select("contact_id, conversation_id, followup_flow_versions(tipo:graph->settings->c01_acompanhamento->>kind)")
      .eq("organization_id", orgId)
      .in("contact_id", contatos)
      .in("status", ["active", "waiting_reply"]),
    sb
      .from("cron_jobs")
      .select("contact_id, next_run_at")
      .eq("organization_id", orgId)
      .in("contact_id", contatos)
      .eq("kind", "at")
      .eq("job_kind", "followup_turn")
      .eq("enabled", true)
      .is("cancelled_at", null),
  ]);
  if (negocios.error || acompanhamentos.error || retornos.error) return conversas;

  const negocioPorContato = new Map(
    [...agrupar((negocios.data ?? []) as unknown as Negocio[])].map(([k, v]) => [k, negocioDoContato(v)]),
  );
  const acompPorContato = agrupar((acompanhamentos.data ?? []) as unknown as Acompanhamento[]);
  const retornosPorContato = agrupar((retornos.data ?? []) as { contact_id: string; next_run_at: string }[]);

  return conversas.map((conv) => {
    const n = negocioPorContato.get(conv.contact_id) ?? null;
    const etapa = Array.isArray(n?.crm_stages) ? n.crm_stages[0] : n?.crm_stages;
    const aberto = n?.status === "open";
    // O acompanhamento é da conversa quando diz qual; sem conversa, vale para o contato.
    const acomps = (acompPorContato.get(conv.contact_id) ?? []).filter(
      (a) => a.conversation_id === null || a.conversation_id === conv.id,
    );
    const sinais: SinaisDoNegocio = {
      etapa: etapa?.name ?? null,
      fechado: Boolean(n) && !aberto,
      etiquetas_do_negocio: n?.tags ?? [],
      retornos: [
        ...(retornosPorContato.get(conv.contact_id) ?? []).map((r) => r.next_run_at),
        ...(aberto && n?.retorno ? [n.retorno] : []),
      ],
      acompanhamento: acomps.length > 0,
      acompanhamento_de_pagamento: acomps.some((a) => tipoDaVersao(a) === "pagamento"),
    };
    return { ...conv, c01_quadro: sinais };
  });
}
