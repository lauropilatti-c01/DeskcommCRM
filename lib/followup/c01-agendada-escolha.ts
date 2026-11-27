import { z } from "zod";
import type { Queryable } from "@/lib/agent-engine/queue/queue";
import {
  CHANNEL_PROVIDER_META,
  capabilitiesOf,
  PROVIDERS_DE_MENSAGEM,
} from "@/lib/channels/capabilities";
import { deriveTemplateContract } from "@/lib/channels/meta/template-contract";
import { missingSlots, slotKey } from "@/lib/channels/meta/build-components";
import { renderTemplateBody, renderTemplatePreview } from "@/lib/channels/meta/render-template";
import { conteudoDoModelo } from "@/lib/channels/meta/conteudo-modelo";
import { conferirFluxoC01CP } from "./c01-controle-pagamento";
import type { TipoC01CP } from "./c01-controle-pagamento";

export const escolhaAgendada = z.discriminatedUnion("tipo", [
  z
    .object({
      tipo: z.literal("modelo"),
      nome: z.string().min(1).max(512),
      idioma: z.string().min(1).max(30),
      channel_session_id: z.uuid(),
      contrato: z.string().max(128).nullable(),
      conteudo: z.string().min(1).max(20_000),
      valores: z.record(z.string().max(150), z.string().max(4096)),
    })
    .strict(),
  z
    .object({
      tipo: z.literal("sequencia"),
      nome: z.string().min(1).max(512),
      pointer_id: z.uuid(),
      version_id: z.uuid(),
    })
    .strict(),
]);
export type EscolhaAgendada = z.infer<typeof escolhaAgendada>;
type Modelo = {
  nome: string;
  idioma: string;
  channel_session_id: string;
  contrato: string | null;
  components: Parameters<typeof deriveTemplateContract>[0]["components"];
  parameter_format: string;
};
type Sequencia = {
  nome: string;
  pointer_id: string;
  version_id: string;
  tipo: TipoC01CP | null;
  somente_modelos: boolean;
};
type Opcoes = { modelos: Modelo[]; sequencias: Sequencia[] };

export async function opcoesDaAgendada(
  db: Queryable,
  org: string,
  conversa: string,
  autor: string,
): Promise<Opcoes> {
  const modelos = await db.query(
    `/* c01:agendada:modelos */ select nome, idioma, channel_session_id, contrato, components, parameter_format from (
        select distinct on (t.name,t.language) t.name as nome,t.language as idioma,cs.id as channel_session_id,
          t.contract_hash as contrato,t.components,t.parameter_format,t.status
        from conversations cv join channel_sessions cs on cs.organization_id=cv.organization_id and cs.id=cv.channel_session_id
        join meta_templates t on t.organization_id=cv.organization_id and (t.channel_session_id=cs.id or
          (t.channel_session_id is null and cs.provider=$3 and cs.meta_waba_id=t.waba_id))
        where cv.organization_id=$1 and cv.id=$2 and cs.provider=any($4::text[])
        order by t.name,t.language,(t.channel_session_id is not null) desc
      ) ultimas where status='APPROVED' order by nome,idioma`,
    [
      org,
      conversa,
      CHANNEL_PROVIDER_META,
      PROVIDERS_DE_MENSAGEM.filter((provider) => capabilitiesOf(provider).canManageTemplates),
    ],
  );
  const fluxos = await db.query(
    `/* c01:agendada:sequencias */ select p.id, p.name, p.active_version_id, p.trigger_config, v.graph,
       v.graph->'settings'->'c01_acompanhamento'->>'kind' as tipo, u.role as papel,
       (cv.assignee_kind='user' and cv.assigned_to_user_id=u.user_id) as propria
     from conversations cv join user_organizations u on u.organization_id=cv.organization_id and u.user_id=$3 and u.revoked_at is null
     join followup_flow_pointers p on p.organization_id=cv.organization_id
     join followup_flow_versions v on v.organization_id=p.organization_id and v.pointer_id=p.id and v.id=p.active_version_id
     where cv.organization_id=$1 and cv.id=$2 and p.status='active' and p.surface='followup'
     and p.trigger_config->>'kind'='manual' order by p.name,p.id`,
    [org, conversa, autor],
  );
  const sequencias = fluxos.rows.flatMap((f) => {
    const tipo = f.tipo as TipoC01CP | null;
    if (tipo === "pagamento" || tipo === "controle") {
      if (
        !f.propria ||
        !conferirFluxoC01CP(
          tipo,
          fluxos.rows.filter((x) => x.tipo === tipo) as Parameters<typeof conferirFluxoC01CP>[1],
        ).ok
      )
        return [];
    } else if (tipo || !["manager", "admin"].includes(f.papel)) return [];
    const nodes: Array<{ type: string; config?: { mode?: string } }> = Array.isArray(f.graph?.nodes)
      ? f.graph.nodes
      : [];
    const somenteModelos =
      nodes.some((n) => n.type === "action") &&
      nodes.every(
        (n) =>
          ["trigger", "end", "wait", "condition"].includes(n.type) ||
          (n.type === "action" && n.config?.mode === "template"),
      );
    return [
      {
        somente_modelos: somenteModelos,
        nome: String(f.name),
        pointer_id: String(f.id),
        version_id: String(f.active_version_id),
        tipo,
      },
    ];
  });
  return { modelos: modelos.rows as Modelo[], sequencias };
}

export function resolverEscolha(opcoes: Opcoes, escolha: EscolhaAgendada) {
  if (escolha.tipo === "sequencia") {
    const sequencia = opcoes.sequencias.find(
      (s) =>
        s.pointer_id === escolha.pointer_id &&
        s.version_id === escolha.version_id &&
        s.nome === escolha.nome,
    );
    return sequencia ? { tipo: "sequencia" as const, texto: sequencia.nome, sequencia } : null;
  }
  const m = opcoes.modelos.find(
    (m) =>
      m.nome === escolha.nome &&
      m.idioma === escolha.idioma &&
      m.channel_session_id === escolha.channel_session_id &&
      m.contrato === escolha.contrato,
  );
  if (!m) return null;
  const meta = { name: m.nome, language: m.idioma, parameterFormat: m.parameter_format };
  const contrato = deriveTemplateContract({
    ...meta,
    parameter_format: m.parameter_format,
    components: m.components,
  });
  const chaves = new Set(contrato.slots.map((s) => slotKey(s.address, s.key)));
  if (
    missingSlots(contrato, escolha.valores).length ||
    Object.keys(escolha.valores).some((k) => !chaves.has(k))
  )
    return null;
  const previa = renderTemplatePreview(m.components, escolha.valores, meta);
  if (conteudoDoModelo(previa) !== escolha.conteudo) return null;
  const texto = renderTemplateBody(m.components, escolha.valores, meta);
  return texto.trim() && texto.length <= 4096 ? { tipo: "modelo" as const, texto } : null;
}
