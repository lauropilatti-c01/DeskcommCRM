/**
 * (C01, -c01.34) Retorno pedido pela EQUIPE, pelo Claude da pessoa (chave pessoal com
 * `followups:person`). Três pontas, um contrato:
 *   - agendar: `lib/mcp/tools/retorno-da-equipe.ts` grava `payload.equipe` (este schema);
 *   - disparar: `followup-turn` chama `conferirRetornoDaEquipeNoEnvio` ANTES de qualquer IA e a
 *     mesma conferência roda de novo no corte do envio, sob a trava do contato
 *     (`assertAcompanhamentoC01Supabase`): horário, pedido vivo, conversa, agente fixado, resposta
 *     nova, janela de 24 h, modelo e destino, compra;
 *   - passagem combinada: só o RECIBO do envio deste job (`reciboDoEnvio`) deixa na conversa a marca
 *     que o turno seguinte lê (`lerMarcaDoRetorno`). A resposta do lead é classificada antes do modelo
 *     (`decisaoDaResposta`): aceite abre o caso; a conversa só passa à pessoa depois do aviso com
 *     recibo (`concluirPassagemCombinada`), consumindo a mesma marca. Recusa encerra o combinado.
 * Nada aqui muda o retorno da própria Marina (CRM-101: `callback_enabled=false` continua).
 */
import { z } from "zod";

import type { Queryable } from "@/lib/agent-engine/queue/queue";
import { sqlNaoContatar } from "@/lib/contacts/nao-contatar";
import { definicaoNaConexao } from "@/lib/channels/linha-do-espelho";
import { renderTemplateBody, renderTemplatePreview } from "@/lib/channels/meta/render-template";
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
    /** Um por confirmação; é ele que liga o retorno, o disparo, o cancelamento e a marca. */
    pedido_id: z.string().uuid(),
    conversation_id: z.string().uuid(),
    pedido_por_user_id: z.string().uuid(),
    /** O pedido que este substitui, conferido sob a trava do contato antes de gravar (null: não substitui nada). */
    substitui_pedido_id: z.string().uuid().nullable(),
    /** Todos os pedidos trocados por este: a troca reescreve a MESMA linha, e a confirmação antiga de um deles não renasce. */
    substituidos: z.array(z.string().uuid()).max(50).optional(),
    pedido_por_nome: z.string().max(120).nullable(),
    o_que_perguntar: z.string().min(1).max(600),
    transferir_para_user_id: z.string().uuid().nullable(),
    transferir_para_nome: z.string().max(120).nullable(),
    modo: z.enum(["agente", "modelo"]),
    /** A Marina que escreve: o agente que o roteador dá à conversa na prévia (sem mensagem do lead, só leitura). Só ele dispara. */
    agente_id: z.string().uuid(),
    modelo: z
      .object({
        nome: z.string().min(1),
        idioma: z.string().min(1),
        valores: z.record(z.string(), z.string()),
        contrato: z.string().nullable(),
        channel_session_id: z.string().uuid(),
        /** A prévia exata (cabeçalho, corpo, rodapé, botões) mostrada na confirmação: o contrato da Meta só cobre os parâmetros. */
        conteudo: z.string().min(1).max(20_000),
        destino: z.string().nullable(),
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

/** JSON com as chaves em ordem: dois pedidos iguais dão o mesmo texto. */
function canonico(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonico).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonico((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** A prévia do modelo como texto estável, para guardar no pedido e comparar no disparo. */
export const conteudoDoModelo = (previa: unknown): string => canonico(previa);

/** O pedido inteiro (conversa, hora, assunto, quem pediu, para quem passa, modelo e texto), menos a identidade. */
export function mesmoPedido(a: PedidoDaEquipe, b: PedidoDaEquipe): boolean {
  const sem = ({ pedido_id: _i, agendado_em: _a, substitui_pedido_id: _s, substituidos: _h, ...resto }: PedidoDaEquipe) => canonico(resto);
  return sem(a) === sem(b);
}

const palavras = (s: string) => normalizar(s).split(" ").filter(Boolean);
const AFIRMA = new Set(["sim", "s", "ss", "pode", "claro", "quero", "ok", "okay", "beleza", "blz", "bora", "combinado", "perfeito",
  "certeza", "aceito", "fechado", "isso", "uhum", "aham", "show", "top", "firmeza", "manda", "otimo", "positivo", "partiu"]);
const LIGA_DO_ACEITE = new Set(["com", "ser", "por", "favor", "me", "pra", "para", "a", "o", "ela", "ele", "e", "falar", "conversar",
  "continuar", "seguir", "passar", "passa", "obrigado", "obrigada", "obg", "valeu", "entao", "ta", "vamos", "la", "de", "da", "do",
  "agora", "ja", "demais", "mesmo", "pode"]);
const NEGA = new Set(["nao", "n", "nem", "nunca", "dispenso", "negativo"]);
const LIGA_DA_RECUSA = new Set(["quero", "obrigado", "obrigada", "obg", "valeu", "agora", "por", "enquanto", "prefiro", "precisa",
  "tudo", "bem", "ok", "sem", "interesse", "falar", "com", "ela", "ele", "a", "o", "pra", "para", "me", "passar", "continuar",
  "conversar", "seguir", "mas", "e", "eu", "no", "momento", "ta", "assim", "mesmo", "so", "aqui", "voce", "contigo", "necessario"]);

export type RespostaAoRetorno = "aceite" | "recusa" | "duvida";

/**
 * A resposta do lead à pergunta "quer falar com X?", decidida sem o modelo. Aceite só com palavras de
 * aceite (e o nome da pessoa); recusa só com negação e palavras de recusa; o resto, pergunta incluída,
 * é dúvida. Na dúvida, ninguém passa e nada se encerra.
 */
export function classificarResposta(textos: readonly string[], nomeDaPessoa: string): RespostaAoRetorno {
  if (textos.some((t) => t.includes("?"))) return "duvida";
  const nome = new Set(palavras(nomeDaPessoa));
  const ws = textos.flatMap(palavras);
  if (ws.length === 0) return "duvida";
  const nega = ws.some((w) => NEGA.has(w)) || (ws.includes("sem") && ws.includes("interesse"));
  if (nega) return ws.every((w) => NEGA.has(w) || LIGA_DA_RECUSA.has(w) || nome.has(w)) ? "recusa" : "duvida";
  return ws.some((w) => AFIRMA.has(w)) && ws.every((w) => AFIRMA.has(w) || LIGA_DO_ACEITE.has(w) || nome.has(w)) ? "aceite" : "duvida";
}

export type EstadoDaResposta = RespostaAoRetorno | "sem_oferta";

const primeiroNome = (nome: string) => nome.trim().split(/\s+/)[0] ?? "";
/** A pergunta de passagem, sempre igual: só a resposta a ESTA pergunta, enviada de fato, passa a conversa. */
export function perguntaDaPassagem(nome: string): string {
  return `Quer que eu passe a conversa para ${primeiroNome(nome)}, da nossa equipe?`;
}
/** O aviso depois do aceite, sempre igual: a atribuição exige o recibo DESTE texto. */
export function avisoDaPassagem(nome: string): string {
  return `Combinado! ${primeiroNome(nome)}, da nossa equipe, vai continuar a conversa com você por aqui.`;
}
const contemFrase = (texto: string, frase: string) => ` ${normalizar(texto)} `.includes(` ${normalizar(frase)} `);
/** A pergunta fixa é a única escolha da mensagem: um só "?" e ela no fim ("…? Ou prefere continuar comigo?" não vale). */
const ofertaUnica = (texto: string, nome: string) =>
  (texto.match(/\?/g) ?? []).length === 1 && ` ${normalizar(texto)} `.endsWith(` ${normalizar(perguntaDaPassagem(nome))} `);

export interface MensagemDoRetorno {
  direction: "inbound" | "outbound";
  body: string;
  sent_at: string;
  /** Saída com id do WhatsApp e status de enviada; entrada: sempre true. */
  enviada: boolean;
}

/**
 * O que as mensagens do lead, AINDA SEM RESPOSTA e posteriores ao retorno, dizem sobre a passagem. Só
 * valem se a última mensagem enviada antes delas foi a pergunta fixa de passagem, com recibo de envio.
 * `saidasAntesDe`: na releitura da atribuição, as saídas deste turno (o aviso) não contam, e a resposta
 * inteira do cliente, inclusive a que chegou depois da primeira decisão, é decidida de novo.
 */
export function decisaoDaResposta(marca: MarcaDoRetorno, mensagens: readonly MensagemDoRetorno[], saidasAntesDe?: string): EstadoDaResposta {
  if (!marca.transferir_para_user_id || !marca.transferir_para_nome) return "sem_oferta";
  const desde = Date.parse(marca.enviado_em);
  const corte = saidasAntesDe ? Date.parse(saidasAntesDe) : Infinity;
  const depois = mensagens.filter((m) => Date.parse(m.sent_at) >= desde && (m.direction === "inbound" || Date.parse(m.sent_at) < corte));
  let i = depois.length;
  const pendentes: string[] = [];
  let semTexto = false;
  while (i > 0 && depois[i - 1]!.direction === "inbound") {
    i -= 1;
    if (depois[i]!.body.trim() !== "") pendentes.unshift(depois[i]!.body);
    else semTexto = true;
  }
  const oferta = i > 0 ? depois[i - 1]! : null;
  if (!oferta?.enviada || !ofertaUnica(oferta.body, marca.transferir_para_nome)) return "sem_oferta";
  // Entrada sem texto (áudio sem transcrição, imagem) pode ser a retratação: dúvida até ser lida ou a pergunta ser refeita.
  if (semTexto) return "duvida";
  if (!pendentes.length) return "sem_oferta";
  return classificarResposta(pendentes, marca.transferir_para_nome);
}

/** Lê do banco as mensagens desde o retorno (com o recibo das saídas) e decide. */
export async function lerRespostaAoRetorno(
  db: Queryable,
  scope: { organizationId: string; conversationId: string },
  marca: MarcaDoRetorno,
  saidasAntesDe?: string,
): Promise<EstadoDaResposta> {
  const rows = (
    await db.query(
      `/* c01:retorno-equipe:respostas */ select direction, coalesce(body, media_derived_text, '') as body,
         coalesce(sent_at, created_at) as sent_at,
         (direction = 'inbound' or (external_id is not null and status in ('sent', 'delivered', 'read'))) as enviada
         from messages where organization_id = $1 and conversation_id = $2 and coalesce(sent_at, created_at) >= $3
        order by coalesce(sent_at, created_at), created_at, id`,
      [scope.organizationId, scope.conversationId, marca.enviado_em],
    )
  ).rows as { direction: "inbound" | "outbound"; body: string; sent_at: Date | string; enviada: boolean }[];
  return decisaoDaResposta(
    marca,
    rows.map((r) => ({ ...r, sent_at: new Date(r.sent_at).toISOString() })),
    saidasAntesDe,
  );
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
 * Releitura antes da IA e de novo no corte do envio, sob a trava do contato. Nada aqui envia: devolve se
 * pode enviar, se não envia (o retorno termina sem mensagem) ou se espera a compra ser confirmada. Erro de
 * leitura sobe (a fila tenta de novo). `agenteId` é o agente fixado para este disparo; sem ele, não sai.
 */
export async function conferirRetornoDaEquipeNoEnvio(
  db: Queryable,
  scope: { organizationId: string; contactId: string; conversationId: string },
  payload: { equipe?: unknown; promised_at?: unknown },
  agora: Date,
  compra: LeitorDeCompra,
  agenteId: string | null,
): Promise<DecisaoNoEnvio> {
  const parsed = pedidoDaEquipeSchema.safeParse(payload.equipe);
  if (!parsed.success) return { tipo: "nao_enviar", motivo: "pedido_invalido" };
  const pedido = parsed.data;
  if (pedido.conversation_id !== scope.conversationId) return { tipo: "nao_enviar", motivo: "conversa_diferente" };
  // Já no primeiro disparo: o agente roteado agora tem de ser a Marina autorizada na prévia.
  if (agenteId !== pedido.agente_id) return { tipo: "nao_enviar", motivo: "agente_mudou" };
  const hora = horaDeBrasilia(agora);
  if (hora < 8 || hora >= 21) return { tipo: "nao_enviar", motivo: "fora_do_horario" };
  const row = (
    await db.query(
      `/* c01:retorno-equipe:estado */ select cv.status, cv.assignee_kind, cv.assigned_to_user_id,
         (cv.bot_silenced_until is not null and cv.bot_silenced_until > $4::timestamptz) as silenciada,
         cv.last_inbound_at, cv.channel_session_id, c.phone_number, c.is_blocked, c.ai_opt_out, c.force_human, c.is_anonymized, c.is_personal,
         c.is_merged_into, ${sqlNaoContatar("c")} as nao_contatar,
         l.id as lead_id, l.status as lead_status, l.custom_fields->>'produto_chave' as produto_chave,
         exists (select 1 from ai_agents a where a.organization_id = cv.organization_id and a.id = $5::uuid
                   and a.archived_at is null and a.paused_at is null and a.operation_mode = 'automatic') as agente_ativo,
         (select bool_or(j.cancelled_at is not null or j.cancel_reason is not null) from cron_jobs j
           where j.organization_id = cv.organization_id and j.contact_id = cv.contact_id
             and j.payload->'equipe'->>'pedido_id' = $6) as pedido_cancelado
       from conversations cv
       join contacts c on c.organization_id = cv.organization_id and c.id = cv.contact_id
       left join lateral (
         select id, status, custom_fields from crm_leads
          where organization_id = cv.organization_id and contact_id = cv.contact_id
          order by updated_at desc limit 1
       ) l on true
       where cv.organization_id = $1 and cv.id = $2 and cv.contact_id = $3`,
      [scope.organizationId, scope.conversationId, scope.contactId, agora.toISOString(), agenteId, pedido.pedido_id],
    )
  ).rows[0] as Record<string, unknown> | undefined;
  if (!row) return { tipo: "nao_enviar", motivo: "conversa_indisponivel" };
  // Cancelado pela pessoa (antes ou durante o disparo) ou trocado por outro pedido: não sai.
  if (row.pedido_cancelado === true) return { tipo: "nao_enviar", motivo: "cancelado" };
  if (row.pedido_cancelado !== false) return { tipo: "nao_enviar", motivo: "pedido_substituido" };
  // Agente fixado pausado, arquivado ou fora do automático segura o retorno (parar é parar tudo).
  if (row.agente_ativo !== true) return { tipo: "nao_enviar", motivo: "marina_pausada" };
  // Pessoal: o contato pode ter sido marcado depois da prévia; a criação confere, a saída confere de novo.
  if (row.is_blocked || row.ai_opt_out || row.is_anonymized || row.is_merged_into || row.is_personal)
    return { tipo: "nao_enviar", motivo: "contato_restrito" };
  // (C01, -c01.39) Etiqueta "não chamar": o retorno marcado sai sozinho, então conta como automático.
  if (row.nao_contatar) return { tipo: "nao_enviar", motivo: "nao_contatar" };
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
  } else if (
    !pedido.modelo ||
    row.channel_session_id !== pedido.modelo.channel_session_id ||
    (row.phone_number ?? null) !== pedido.modelo.destino
  ) {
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
  const limite = Date.parse(typeof payload.promised_at === "string" ? payload.promised_at : pedido.agendado_em) + LIMITE_DE_ESPERA_MS;
  if (+ate > limite || horaDeBrasilia(ate) >= 21) return { tipo: "nao_enviar", motivo: "compra_nao_confirmada" };
  return { tipo: "adiar", ate, motivo: "compra_em_coleta" };
}

/** A consulta de compra do retorno: com o produto da oferta, ou sem oferta. A mesma no disparo e no corte do envio. */
export function leitorDeCompraDaEquipe(db: Queryable, organizationId: string, contactId: string, signal: AbortSignal): LeitorDeCompra {
  return async ({ leadId, productKey, now }) => {
    const comum = { db, organizationId, contactId, leadId, now, signal };
    if (productKey) {
      const { lerSituacaoFinanceira } = await import("@/lib/leads/fonte-financeira");
      return lerSituacaoFinanceira({ ...comum, productKey });
    }
    const { lerSituacaoFinanceiraSemOferta } = await import("@/lib/leads/fonte-financeira-sem-oferta");
    return lerSituacaoFinanceiraSemOferta({ ...comum, productKey: null, finalidade: "sem_oferta" });
  };
}

/**
 * O recibo do envio DESTE job: a mensagem que o ledger aceitou, nesta conversa, com id do WhatsApp e
 * status de saída. Devolve o instante da primeira (também na repetição do mesmo job) ou null.
 */
export async function reciboDoEnvio(
  db: Queryable,
  scope: { organizationId: string; conversationId: string },
  jobId: string,
): Promise<string | null> {
  const row = (
    await db.query(
      `/* c01:retorno-equipe:recibo */ select min(coalesce(m.sent_at, m.created_at)) as enviado_em
         from send_ledger s
         join messages m on m.organization_id = s.organization_id and m.id = s.crm_message_id
        where s.organization_id = $1 and s.job_id = $2 and s.status = 'accepted'
          and m.conversation_id = $3 and m.direction = 'outbound' and m.external_id is not null
          and m.status in ('sent', 'delivered', 'read')`,
      [scope.organizationId, jobId, scope.conversationId],
    )
  ).rows[0] as { enviado_em?: Date | string | null } | undefined;
  return row?.enviado_em ? new Date(row.enviado_em).toISOString() : null;
}

/**
 * Depois de um envio com recibo: a conversa ganha a marca da passagem combinada, salvo se o pedido foi
 * cancelado no meio. Quem chama segura a trava do contato (a mesma do cancelamento).
 */
export async function gravarMarcaDoRetorno(
  db: Queryable,
  scope: { organizationId: string; contactId: string; conversationId: string },
  marca: MarcaDoRetorno,
): Promise<boolean> {
  const r = await db.query(
    `/* c01:retorno-equipe:marca */ update conversations
        set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb)
      where organization_id = $1 and id = $2 and contact_id = $5
        and not exists (select 1 from cron_jobs j where j.organization_id = $1 and j.contact_id = $5
                          and j.payload->'equipe'->>'pedido_id' = $6
                          and (j.cancelled_at is not null or j.cancel_reason is not null))`,
    [
      scope.organizationId,
      scope.conversationId,
      MARCA_DO_RETORNO,
      JSON.stringify(marcaDoRetornoSchema.parse(marca)),
      scope.contactId,
      marca.retorno_id,
    ],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Tira a marca DESTE retorno (nunca a de outro pedido que a tenha substituído). */
export async function tirarMarcaDoRetorno(
  db: Queryable,
  scope: { organizationId: string; conversationId: string },
  retornoId: string,
): Promise<boolean> {
  const r = await db.query(
    `/* c01:retorno-equipe:tirar-marca */ update conversations set metadata = metadata - $3
      where organization_id = $1 and id = $2 and metadata->$3->>'retorno_id' = $4`,
    [scope.organizationId, scope.conversationId, MARCA_DO_RETORNO, retornoId],
  );
  return (r.rowCount ?? 0) > 0;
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

/**
 * Conclui a passagem combinada: só com o recibo do aviso que cita a pessoa (enviado por este job depois
 * de `desde`) e, numa transação, com a conversa ainda livre, a pessoa ainda ativa e a MESMA marca. A
 * atribuição consome a marca. Sem recibo, nada muda e o caso aberto fica para a equipe.
 */
export async function concluirPassagemCombinada(
  pool: { connect(): Promise<{ query: Queryable["query"]; release(err?: Error): void }> },
  scope: { organizationId: string; contactId: string; conversationId: string },
  marca: MarcaDoRetorno,
  jobId: string,
  desde: string,
): Promise<"atribuida" | "sem_aviso" | "mudou"> {
  const db = await pool.connect();
  let erro: Error | undefined;
  try {
    const avisos = (
      await db.query(
        `/* c01:retorno-equipe:aviso */ select m.body from send_ledger s
           join messages m on m.organization_id = s.organization_id and m.id = s.crm_message_id
          where s.organization_id = $1 and s.job_id = $2 and s.status = 'accepted' and m.conversation_id = $3
            and m.direction = 'outbound' and m.external_id is not null and m.status in ('sent', 'delivered', 'read')
            and m.created_at >= $4`,
        [scope.organizationId, jobId, scope.conversationId, desde],
      )
    ).rows as { body: string | null }[];
    const aviso = marca.transferir_para_nome ? avisoDaPassagem(marca.transferir_para_nome) : null;
    if (!aviso || !avisos.some((a) => contemFrase(a.body ?? "", aviso))) return "sem_aviso";
    await db.query("begin");
    const ok = (
      await db.query(
        `/* c01:retorno-equipe:revalidar */ select 1 from conversations cv
           join contacts c on c.organization_id = cv.organization_id and c.id = cv.contact_id
          where cv.organization_id = $1 and cv.id = $2 and cv.contact_id = $3
            and cv.assigned_to_user_id is null and cv.status in ('open', 'pending', 'ai_handling')
            and not coalesce(cv.bot_silenced_until > now(), false)
            and cv.metadata->$4->>'retorno_id' = $5
            and not c.is_blocked and not c.ai_opt_out and not c.force_human and not c.is_personal
            and exists (select 1 from user_organizations u where u.organization_id = $1 and u.user_id = $6
                          and u.revoked_at is null and u.role in ('agent', 'manager', 'admin'))
          for update of cv`,
        [scope.organizationId, scope.conversationId, scope.contactId, MARCA_DO_RETORNO, marca.retorno_id, marca.transferir_para_user_id],
      )
    ).rowCount;
    // Com a conversa travada, a resposta do cliente é relida inteira: uma retratação chegada depois da
    // primeira decisão ("não, espera") desfaz o aceite e ninguém recebe a conversa.
    if (!ok || (await lerRespostaAoRetorno(db, scope, marca, desde)) !== "aceite") {
      await db.query("rollback");
      return "mudou";
    }
    await db.query(`select 1 from public.fn_conversation_assign($1, $2, $3, 'transfer', null, true)`, [
      scope.organizationId,
      scope.conversationId,
      marca.transferir_para_user_id,
    ]);
    await tirarMarcaDoRetorno(db, scope, marca.retorno_id);
    await db.query("commit");
    return "atribuida";
  } catch (e) {
    erro = e instanceof Error ? e : new Error(String(e));
    await db.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    db.release(erro);
  }
}

/** O que a Marina lê no turno com a marca. Texto fixo; o pedido da pessoa vai entre aspas. */
export function blocoDoRetornoDaEquipe(m: MarcaDoRetorno, estado: EstadoDaResposta = "sem_oferta"): string {
  const quem = m.pedido_por_nome ? `a pedido de ${m.pedido_por_nome}, da equipe` : "a pedido da equipe";
  const linhas = [
    "## Retorno combinado pela equipe",
    `Você voltou a falar com este cliente ${quem}, para tratar disto: "${m.o_que_perguntar}".`,
  ];
  const nome = m.transferir_para_user_id ? m.transferir_para_nome : null;
  if (nome && estado === "aceite") {
    linhas.push(
      `O cliente aceitou e o caso já está aberto. Envie exatamente esta mensagem, sem acrescentar nada neste turno: "${avisoDaPassagem(nome)}"`,
    );
  } else if (nome && estado === "recusa") {
    linhas.push(`O cliente recusou falar com ${nome}. Não ofereça de novo e não diga que vai passar a conversa.`);
  } else if (nome) {
    linhas.push(
      (estado === "duvida" ? "A resposta do cliente à pergunta de passagem não foi um sim claro. Responda o que ele disse e, se ainda fizer sentido, confirme com a pergunta abaixo. " : "") +
        `Se fizer sentido oferecer que ${nome} continue a conversa, faça esta pergunta, com estas palavras exatas: "${perguntaDaPassagem(nome)}". ` +
        "Só um sim do cliente a essa pergunta passa a conversa: até lá, não diga que vai passar.",
    );
  }
  linhas.push("Se ele recusar ou disser que não tem interesse agora, agradeça e encerre com cordialidade, sem insistir.");
  return linhas.join("\n");
}

/** O modelo escolhido no pedido, reconferido na hora: aprovado, mesmo contrato, mesma conexão e o MESMO texto da prévia. */
export async function modeloNaHora(db: Queryable, organizationId: string, m: NonNullable<PedidoDaEquipe["modelo"]>) {
  type Linha = { name: string; language: string; status: string; contract_hash: string; components: unknown; parameter_format: string };
  const row = await definicaoNaConexao<Linha>(
    db as Parameters<typeof definicaoNaConexao>[0],
    ["name", "language", "status", "contract_hash", "components", "parameter_format"],
    { organizationId, name: m.nome, language: m.idioma, channelSessionId: m.channel_session_id },
  );
  if (!row || row.status !== "APPROVED" || row.contract_hash !== m.contrato) return null;
  const meta = { name: row.name, language: row.language, parameterFormat: row.parameter_format };
  const componentes = row.components as Parameters<typeof renderTemplateBody>[0];
  if (conteudoDoModelo(renderTemplatePreview(componentes, m.valores, meta)) !== m.conteudo) return null;
  const body = renderTemplateBody(componentes, m.valores, meta);
  if (!body.trim() || body.length > 4096) return null;
  return { body, modelo: { name: row.name, language: row.language, values: m.valores } };
}

export const PREFIXO_NAO_ENVIADO = "nao_enviado:";

/**
 * O desfecho do disparo mais recente deste pedido ainda sem desfecho (o adiado ficou com o dele):
 * `enviado:<instante do recibo>` ou `nao_enviado:<motivo>`. A lista e a tela leem daqui.
 */
export async function registrarResultadoDoRetorno(
  db: Queryable,
  scope: { organizationId: string; contactId: string },
  pedidoId: string,
  resultado: string,
): Promise<void> {
  await db.query(
    `/* c01:retorno-equipe:resultado */ update cron_jobs set last_error = $4, updated_at = now()
      where id = (select id from cron_jobs where organization_id = $1 and contact_id = $2 and enabled = false
                    and cancelled_at is null and last_error is null and payload->'equipe'->>'pedido_id' = $3
                  order by next_run_at desc limit 1)`,
    [scope.organizationId, scope.contactId, pedidoId, resultado],
  );
}

/** O disparo deste pedido terminou sem mensagem: a lista e a tela mostram "não disparado", nunca "concluído". */
export async function registrarNaoEnviado(
  db: Queryable,
  scope: { organizationId: string; contactId: string },
  pedido: unknown,
  motivo: string,
): Promise<void> {
  const pedidoId = (pedido as { pedido_id?: unknown } | null)?.pedido_id;
  if (typeof pedidoId !== "string") return;
  await registrarResultadoDoRetorno(db, scope, pedidoId, `${PREFIXO_NAO_ENVIADO}${motivo}`);
}
