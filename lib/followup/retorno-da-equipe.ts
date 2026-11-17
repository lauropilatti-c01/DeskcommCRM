/**
 * (C01, -c01.34) Retorno pedido pela EQUIPE, pelo Claude da pessoa (chave pessoal com
 * `followups:person`). Três pontas, um contrato:
 *   - agendar: `lib/mcp/tools/retorno-da-equipe.ts` grava `payload.equipe` (este schema);
 *   - disparar: `followup-turn` chama `conferirRetornoDaEquipeNoEnvio` ANTES de qualquer envio
 *     (horário, situação da conversa, resposta nova, janela de 24 h, compra);
 *   - passagem combinada: depois do envio, `gravarMarcaDoRetorno` deixa na conversa a marca que o
 *     turno seguinte lê (`lerMarcaDoRetorno`); só com ela a Marina recebe a ferramenta estreita
 *     `passar_para_pessoa_combinada`, que exige a frase de aceite do lead (`fraseDoLeadConfere`).
 * Nada aqui muda o retorno da própria Marina (CRM-101: `callback_enabled=false` continua).
 */
import { z } from "zod";

import type { Queryable } from "@/lib/agent-engine/queue/queue";
import { definicaoNaConexao } from "@/lib/channels/linha-do-espelho";
import { renderTemplateBody } from "@/lib/channels/meta/render-template";
import type { SituacaoFinanceira } from "@/lib/leads/fonte-financeira";

export const ESCOPO_RETORNO_DA_EQUIPE = "followups:person" as const;
export const ORIGEM_EQUIPE = "equipe";
export const MARCA_DO_RETORNO = "c01_retorno_equipe";
/** A passagem combinada vale por 3 dias depois do envio; depois, a conversa segue sem ela. */
export const VALIDADE_DA_MARCA_MS = 72 * 3_600_000;
/** O texto livre precisa caber com folga dentro das 24 h da última mensagem do lead. */
export const MARGEM_DA_JANELA_MS = 30 * 60_000;
/** Compra ainda sem resposta (coleta em curso): tenta de novo em 5 min, por até 1 h. */
export const ESPERA_DA_COMPRA_MS = 5 * 60_000;
export const LIMITE_DE_ESPERA_MS = 60 * 60_000;
const DIA_MS = 24 * 3_600_000;

export const pedidoDaEquipeSchema = z
  .object({
    pedido_por_nome: z.string().max(120).nullable(),
    o_que_perguntar: z.string().min(1).max(600),
    transferir_para_user_id: z.string().uuid().nullable(),
    transferir_para_nome: z.string().max(120).nullable(),
    modo: z.enum(["agente", "modelo"]),
    modelo: z
      .object({
        nome: z.string().min(1),
        idioma: z.string().min(1),
        valores: z.record(z.string(), z.string()),
        contrato: z.string().nullable(),
        channel_session_id: z.string().uuid(),
      })
      .strict()
      .nullable(),
    agendado_em: z.string().datetime({ offset: true }),
  })
  .strict();
export type PedidoDaEquipe = z.infer<typeof pedidoDaEquipeSchema>;

export const marcaDoRetornoSchema = z
  .object({
    retorno_id: z.string().min(1),
    enviado_em: z.string().datetime({ offset: true }),
    pedido_por_nome: z.string().nullable(),
    o_que_perguntar: z.string(),
    transferir_para_user_id: z.string().uuid().nullable(),
    transferir_para_nome: z.string().nullable(),
  })
  .strict();
export type MarcaDoRetorno = z.infer<typeof marcaDoRetornoSchema>;

/** Dentro das 24 h a Marina escreve livre; fora, só modelo aprovado. Sem mensagem do lead: fora. */
export function modoPelaJanela(ultimaDoLead: string | null, prometido: Date): "agente" | "modelo" {
  const t = ultimaDoLead ? Date.parse(ultimaDoLead) : NaN;
  if (!Number.isFinite(t)) return "modelo";
  return +prometido + MARGEM_DA_JANELA_MS < t + DIA_MS ? "agente" : "modelo";
}

export function normalizar(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export interface MembroDaEquipe {
  user_id: string;
  nome: string | null;
}

/** "Priscila" → a única pessoa ativa cujo nome começa por (ou é) isso. Ambíguo ou ausente: recusa. */
export function resolverPessoa(
  alvo: string,
  membros: readonly MembroDaEquipe[],
): { ok: true; pessoa: MembroDaEquipe & { nome: string } } | { ok: false; candidatos: string[] } {
  const a = normalizar(alvo);
  const comNome = membros.filter((m): m is MembroDaEquipe & { nome: string } => !!m.nome && normalizar(m.nome) !== "");
  if (a === "") return { ok: false, candidatos: comNome.map((m) => m.nome) };
  const exatos = comNome.filter((m) => normalizar(m.nome) === a);
  const achados = exatos.length > 0 ? exatos : comNome.filter((m) => (normalizar(m.nome) + " ").startsWith(a + " "));
  return achados.length === 1 ? { ok: true, pessoa: achados[0]! } : { ok: false, candidatos: comNome.map((m) => m.nome) };
}

/** A frase de aceite tem de estar, como o lead escreveu, numa mensagem dele depois do retorno. */
export function fraseDoLeadConfere(frase: string, mensagensDoLead: readonly string[]): boolean {
  const f = normalizar(frase);
  if (f.length < 2) return false;
  return mensagensDoLead.some((m) => ` ${normalizar(m)} `.includes(` ${f} `));
}

export function marcaValida(valor: unknown, agora: Date): MarcaDoRetorno | null {
  const m = marcaDoRetornoSchema.safeParse(valor);
  if (!m.success) return null;
  const t = Date.parse(m.data.enviado_em);
  return t <= +agora && +agora - t < VALIDADE_DA_MARCA_MS ? m.data : null;
}

export type DecisaoNoEnvio =
  | { tipo: "enviar"; pedido: PedidoDaEquipe }
  | { tipo: "nao_enviar"; motivo: string }
  | { tipo: "adiar"; ate: Date; motivo: string };

export type LeitorDeCompra = (input: { leadId: string; productKey: string | null; now: Date }) => Promise<SituacaoFinanceira>;

/** Hora de Brasília (sem horário de verão desde 2019), a mesma conta de `conferirRetornoNoEnvioC01`. */
function horaDeBrasilia(agora: Date): number {
  return new Date(+agora - 3 * 3_600_000).getUTCHours();
}

/**
 * Releitura no corte final. Nada aqui envia: devolve se pode enviar, se não envia (o retorno termina
 * sem mensagem) ou se espera a compra ser confirmada. Erro de leitura sobe (a fila tenta de novo).
 */
export async function conferirRetornoDaEquipeNoEnvio(
  db: Queryable,
  scope: { organizationId: string; contactId: string; conversationId: string; channelSessionId: string },
  payload: { equipe?: unknown; promised_at?: string | null },
  agora: Date,
  compra: LeitorDeCompra,
): Promise<DecisaoNoEnvio> {
  const parsed = pedidoDaEquipeSchema.safeParse(payload.equipe);
  if (!parsed.success) return { tipo: "nao_enviar", motivo: "pedido_invalido" };
  const pedido = parsed.data;
  const hora = horaDeBrasilia(agora);
  if (hora < 8 || hora >= 21) return { tipo: "nao_enviar", motivo: "fora_do_horario" };
  const row = (
    await db.query(
      `/* c01:retorno-equipe:estado */ select cv.status, cv.assignee_kind, cv.assigned_to_user_id,
         (cv.bot_silenced_until is not null and cv.bot_silenced_until > $4::timestamptz) as silenciada,
         cv.last_inbound_at, cv.channel_session_id, c.is_blocked, c.ai_opt_out, c.force_human, c.is_anonymized,
         c.is_merged_into, l.id as lead_id, l.status as lead_status, l.custom_fields->>'produto_chave' as produto_chave,
         exists (select 1 from ai_agents a where a.organization_id = cv.organization_id and a.archived_at is null
                   and a.paused_at is null and a.operation_mode = 'automatic') as marina_ativa
       from conversations cv
       join contacts c on c.organization_id = cv.organization_id and c.id = cv.contact_id
       left join lateral (
         select id, status, custom_fields from crm_leads
          where organization_id = cv.organization_id and contact_id = cv.contact_id
          order by updated_at desc limit 1
       ) l on true
       where cv.organization_id = $1 and cv.id = $2 and cv.contact_id = $3`,
      [scope.organizationId, scope.conversationId, scope.contactId, agora.toISOString()],
    )
  ).rows[0] as Record<string, unknown> | undefined;
  if (!row) return { tipo: "nao_enviar", motivo: "conversa_indisponivel" };
  // Marina pausada ou fora do automático segura também o retorno pedido pela equipe (parar é parar tudo).
  if (row.marina_ativa === false) return { tipo: "nao_enviar", motivo: "marina_pausada" };
  if (row.is_blocked || row.ai_opt_out || row.is_anonymized || row.is_merged_into)
    return { tipo: "nao_enviar", motivo: "contato_restrito" };
  if (
    row.force_human ||
    row.silenciada ||
    row.assigned_to_user_id ||
    ["human", "user"].includes(String(row.assignee_kind)) ||
    !["open", "pending", "ai_handling"].includes(String(row.status))
  )
    return { tipo: "nao_enviar", motivo: "pessoa_no_comando" };
  const ultimaDoLead = row.last_inbound_at ? new Date(row.last_inbound_at as string) : null;
  if (ultimaDoLead && +ultimaDoLead > Date.parse(pedido.agendado_em))
    return { tipo: "nao_enviar", motivo: "lead_respondeu_antes" };
  if (pedido.modo === "agente") {
    if (!ultimaDoLead || +agora - +ultimaDoLead > DIA_MS - 5 * 60_000)
      return { tipo: "nao_enviar", motivo: "janela_fechada_sem_modelo" };
  } else if (!pedido.modelo || row.channel_session_id !== pedido.modelo.channel_session_id) {
    return { tipo: "nao_enviar", motivo: "modelo_ou_canal_mudou" };
  }
  if (row.lead_status === "won") return { tipo: "nao_enviar", motivo: "comprou" };
  if (typeof row.lead_id !== "string") return { tipo: "nao_enviar", motivo: "sem_negocio" };
  const situacao = await compra({
    leadId: row.lead_id,
    productKey: typeof row.produto_chave === "string" && row.produto_chave ? row.produto_chave : null,
    now: agora,
  });
  if (situacao.status === "confirmado") return { tipo: "nao_enviar", motivo: "comprou" };
  if (situacao.status === "nao_comprou_confirmado" && situacao.complete) return { tipo: "enviar", pedido };
  if (situacao.status === "revisao") return { tipo: "nao_enviar", motivo: "compra_em_revisao" };
  const ate = new Date(+agora + ESPERA_DA_COMPRA_MS);
  const limite = Date.parse(payload.promised_at ?? pedido.agendado_em) + LIMITE_DE_ESPERA_MS;
  if (+ate > limite || horaDeBrasilia(ate) >= 21) return { tipo: "nao_enviar", motivo: "compra_nao_confirmada" };
  return { tipo: "adiar", ate, motivo: "compra_em_coleta" };
}

/** Depois de um envio confirmado: a conversa ganha a marca da passagem combinada. */
export async function gravarMarcaDoRetorno(
  db: Queryable,
  scope: { organizationId: string; conversationId: string },
  marca: MarcaDoRetorno,
): Promise<void> {
  await db.query(
    `/* c01:retorno-equipe:marca */ update conversations
        set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb)
      where organization_id = $1 and id = $2`,
    [scope.organizationId, scope.conversationId, MARCA_DO_RETORNO, JSON.stringify(marcaDoRetornoSchema.parse(marca))],
  );
}

export async function lerMarcaDoRetorno(
  db: Queryable,
  scope: { organizationId: string; conversationId: string },
  agora: Date,
): Promise<MarcaDoRetorno | null> {
  const row = (
    await db.query(
      `/* c01:retorno-equipe:ler-marca */ select metadata->$3 as marca, assigned_to_user_id from conversations
        where organization_id = $1 and id = $2`,
      [scope.organizationId, scope.conversationId, MARCA_DO_RETORNO],
    )
  ).rows[0] as { marca?: unknown; assigned_to_user_id?: string | null } | undefined;
  if (!row || row.assigned_to_user_id) return null;
  return marcaValida(row.marca, agora);
}

/** O que a Marina lê no turno com a marca. Texto fixo; o pedido da pessoa vai entre aspas. */
export function blocoDoRetornoDaEquipe(m: MarcaDoRetorno): string {
  const quem = m.pedido_por_nome ? `a pedido de ${m.pedido_por_nome}, da equipe` : "a pedido da equipe";
  const linhas = [
    "## Retorno combinado pela equipe",
    `Você voltou a falar com este cliente ${quem}, para tratar disto: "${m.o_que_perguntar}".`,
  ];
  if (m.transferir_para_user_id && m.transferir_para_nome) {
    linhas.push(
      `Se o cliente aceitar com clareza falar com ${m.transferir_para_nome}, chame passar_para_pessoa_combinada com a ` +
        `frase exata do cliente que mostra o aceite, ANTES de responder; depois avise numa frase curta que ` +
        `${m.transferir_para_nome} vai continuar a conversa por aqui, como a ferramenta indicar. Dúvida, pedido de mais ` +
        `tempo, recusa ou silêncio NÃO são aceite: nesses casos não chame a ferramenta e siga a conversa normalmente.`,
    );
  }
  linhas.push("Se ele recusar ou disser que não tem interesse agora, agradeça e encerre com cordialidade, sem insistir.");
  return linhas.join("\n");
}

/** O modelo escolhido no pedido, reconferido na hora: aprovado, mesmo contrato, mesma conexão. */
export async function modeloNaHora(db: Queryable, organizationId: string, m: NonNullable<PedidoDaEquipe["modelo"]>) {
  type Linha = { name: string; language: string; status: string; contract_hash: string; components: unknown; parameter_format: string };
  const row = await definicaoNaConexao<Linha>(
    db as Parameters<typeof definicaoNaConexao>[0],
    ["name", "language", "status", "contract_hash", "components", "parameter_format"],
    { organizationId, name: m.nome, language: m.idioma, channelSessionId: m.channel_session_id },
  );
  if (!row || row.status !== "APPROVED" || row.contract_hash !== m.contrato) return null;
  const body = renderTemplateBody(row.components as Parameters<typeof renderTemplateBody>[0], m.valores, {
    name: row.name,
    language: row.language,
    parameterFormat: row.parameter_format,
  });
  if (!body.trim() || body.length > 4096) return null;
  return { body, modelo: { name: row.name, language: row.language, values: m.valores } };
}

export const PREFIXO_NAO_ENVIADO = "nao_enviado:";

/** O retorno terminou sem mensagem: a lista e a tela mostram "não disparado", nunca "concluído". */
export async function registrarNaoEnviado(
  db: Queryable,
  scope: { organizationId: string; contactId: string },
  pedido: unknown,
  motivo: string,
): Promise<void> {
  const agendadoEm = pedidoDaEquipeSchema.safeParse(pedido).data?.agendado_em;
  if (!agendadoEm) return;
  await db.query(
    `/* c01:retorno-equipe:nao-enviado */ update cron_jobs set last_error = $4, updated_at = now()
      where organization_id = $1 and contact_id = $2 and enabled = false and cancelled_at is null
        and payload->'equipe'->>'agendado_em' = $3`,
    [scope.organizationId, scope.contactId, agendadoEm, `${PREFIXO_NAO_ENVIADO}${motivo}`],
  );
}
