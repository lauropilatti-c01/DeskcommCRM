/**
 * (C01, -c01.34) Retorno pedido pela EQUIPE, pelo Claude da pessoa: uma conversa, um retorno.
 * Concessão individual `followups:person` (o servidor nem lista sem ela); o agente é recusado.
 * Regras do disparo e da passagem combinada: `lib/followup/retorno-da-equipe.ts`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { msAteAJanelaAbrir } from "@/lib/agent-engine/agent/janela-de-atendimento";
import { resolveConversationTurn } from "@/lib/agent-engine/agent/resolve-turn-agent";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { comTravaDeEfeito } from "@/lib/agent-engine/db/trava-de-efeito";
import { contatoNaoContatar } from "@/lib/contacts/nao-contatar";
import { pessoaDaChave } from "@/lib/comercial-operacoes/consultas";
import { veAConversa } from "@/lib/escalacao/caso-para-atendente.handler";
import { ORIGEM_AGENDADA } from "@/lib/followup/c01-mensagem-agendada";
import { JANELA_RETORNO_C01 } from "@/lib/followup/c01-retorno";
import {
  ESCOPO_RETORNO_DA_EQUIPE,
  ORIGEM_EQUIPE,
  conteudoDoModelo,
  mesmoPedido,
  modoPelaJanela,
  pedidoDaEquipeSchema,
  reciboDoEnvio,
  resolverPessoa,
  tirarMarcaDoRetorno,
  type PedidoDaEquipe,
} from "@/lib/followup/retorno-da-equipe";
import {
  agendaRetornoNoCrm,
  cancelaRetornoNoCrm,
  CONVERSA_DIFERENTE,
  listaRetornosNoCrm,
  type DepsDoRetorno,
} from "@/lib/followup/retorno-crm";
import type { RetornoAgendado } from "@/lib/followup/retorno";
import type { McpContext, McpToolDefinition } from "../types";
import { resolveUserNames } from "./_users";
import { preparar } from "./enviar-modelo-meta";
import { codigoDaPrevia } from "./modelos-meta";

const JANELA_MS = 30 * 60 * 1000;
const nada = (recusa: string, mensagem: string) => ({ recusa, mensagem, nenhum_agendamento_realizado: true as const });
const emBrasilia = (iso: string) =>
  new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "full", timeStyle: "short" }).format(new Date(iso));

const RECUSA_DO_AGENDADOR: Record<string, string> = {
  instante_invalido: "O horário não foi entendido. Informe data e hora com o fuso, por exemplo 2026-11-18T10:00:00-03:00.",
  instante_no_passado: "Esse horário já passou.",
  instante_fora_da_janela: "Esse horário está perto demais ou longe demais para um retorno.",
  horario_nao_permitido: "A Marina só escreve das 8h às 21h de Brasília. Escolha um horário dentro dessa faixa.",
  ja_existe_retorno: "Este contato já tem um retorno marcado.",
  retorno_alterado: "O retorno deste contato mudou enquanto você confirmava (outro pedido ou outra conversa). Prepare de novo.",
  contato_inexistente: "Não encontrei o contato desta conversa.",
};

const inputShape = {
  conversation_id: z.string().uuid().describe("A conversa do CRM que a pessoa está vendo. Confirme o contato antes."),
  quando: z
    .string()
    .datetime({ offset: true })
    .describe("Instante absoluto com fuso de Brasília, ex.: 2026-11-18T10:00:00-03:00. Nunca relativo."),
  o_que_perguntar: z
    .string()
    .trim()
    .min(3)
    .max(600)
    .describe("O assunto do retorno, nas palavras de quem pediu. A Marina escreve a partir disto."),
  se_aceitar_passar_para: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe("Nome da pessoa da equipe que assume a conversa SE o cliente aceitar com clareza. Vazio: segue com a Marina."),
  modelo: z
    .object({
      nome: z.string().min(1).max(512),
      idioma: z.string().min(2).max(16).default("pt_BR"),
      valores: z.record(z.string(), z.string().max(4096)).default({}),
    })
    .optional()
    .describe("Modelo aprovado da Meta. Obrigatório quando o retorno cai fora das 24 horas da última mensagem do cliente."),
  substituir: z.boolean().default(false).describe("true só para trocar um retorno que a equipe já tinha pedido para este contato."),
  confirmar: z.boolean().default(false),
  codigo_de_confirmacao: z.string().max(20).optional(),
};
type Entrada = z.infer<z.ZodObject<typeof inputShape>>;

function depsDe(ctx: McpContext): DepsDoRetorno {
  return { admin: ctx.supabase, orgId: ctx.organizationId, actor: ctx.actor, requestId: ctx.requestId, horario: JANELA_RETORNO_C01 };
}

async function conversaDe(ctx: McpContext, id: string) {
  const { data: cv } = await ctx.supabase
    .from("conversations")
    .select("id, contact_id, channel_session_id, is_group, last_inbound_at")
    .eq("organization_id", ctx.organizationId)
    .eq("id", id)
    .maybeSingle();
  if (!cv?.contact_id || cv.is_group) return null;
  const { data: c } = await ctx.supabase
    .from("contacts")
    .select("id, display_name, phone_number, is_blocked, is_personal, is_anonymized, tags")
    .eq("organization_id", ctx.organizationId)
    .eq("id", cv.contact_id)
    .maybeSingle();
  if (!c || c.is_blocked || c.is_personal || c.is_anonymized) return null;
  return {
    contactId: c.id as string,
    nome: (c.display_name as string | null) ?? null,
    telefone: (c.phone_number as string | null) ?? null,
    ultimaDoLead: (cv.last_inbound_at as string | null) ?? null,
    canal: (cv.channel_session_id as string | null) ?? null,
    tags: (c.tags as string[] | null) ?? null,
  };
}

const SEM_LOG = { info() {}, warn() {}, error() {}, debug() {} };
/**
 * A Marina que vai escrever: a mesma escolha do disparo. Sem mensagem do lead o roteador não classifica
 * (regra 6): só lê a conversa, sem IA e sem registro de decisão. Pausada ou assistida: nenhuma.
 */
async function marinaDaConversa(ctx: McpContext, conversationId: string, contactId: string, canal: string | null): Promise<string | null> {
  if (!canal) return null;
  const r = await resolveConversationTurn(
    getRequestPool(),
    {} as Parameters<typeof resolveConversationTurn>[1],
    { tenantId: ctx.organizationId, leadId: contactId, jobId: "previa-retorno-da-equipe", conversationId, channelSessionId: canal, inbound: false },
    // Sem mensagem do lead não há decisão a registrar; o no-op garante que a prévia nunca grava.
    { log: SEM_LOG as never, registrarDecisao: async () => {} },
  );
  const a = r.config;
  return a && !a.pausedAt && a.operationMode !== "assisted" ? a.agentId : null;
}

type Recusa = { recusa: string; mensagem: string };
/**
 * Quem pede é uma PESSOA ativa (chave com um vínculo `pessoa:`), que alcança ESTA conversa pela
 * mesma regra do banco (`fn_can_view_conversation`): gestor vê todas; atendente, as dela e as que
 * o modo da empresa deixa ver. Conferido na prévia, na confirmação e no cancelamento.
 */
async function pessoaComAlcance(ctx: McpContext, conversationId: string): Promise<{ user_id: string; nome: string | null } | Recusa> {
  if (ctx.actor.type === "ai_agent" || ctx.role === "ai_operator")
    return { recusa: "so_pessoa", mensagem: "Retorno pedido pela equipe é das pessoas, pelo Claude delas. O agente de atendimento não usa." };
  const pessoa = await pessoaDaChave(ctx.supabase, ctx.organizationId, ctx.apiTokenId);
  if (!pessoa)
    return { recusa: "chave_sem_pessoa", mensagem: "Esta chave não está ligada a uma pessoa ativa da equipe. Peça ao administrador." };
  const [lidoMembro, lidaConversa, lidaOrg] = await Promise.all([
    ctx.supabase.from("user_organizations").select("role").eq("organization_id", ctx.organizationId)
      .eq("user_id", pessoa.user_id).is("revoked_at", null).maybeSingle(),
    ctx.supabase.from("conversations").select("assigned_to_user_id").eq("organization_id", ctx.organizationId)
      .eq("id", conversationId).maybeSingle(),
    ctx.supabase.from("organizations").select("visibility_mode:settings->>visibility_mode").eq("id", ctx.organizationId).maybeSingle(),
  ]);
  // Leitura que falhou não vira a regra padrão: sem saber o alcance, nada é devolvido nem gravado. O modo
  // padrão vale só quando a empresa foi lida e a configuração está mesmo vazia.
  if (lidoMembro.error || lidaConversa.error || lidaOrg.error || !lidaOrg.data)
    return { recusa: "alcance_indisponivel", mensagem: "Não consegui conferir agora o seu acesso a esta conversa. Nada mudou; tente de novo em instantes." };
  const { data: membro } = lidoMembro;
  const { data: cv } = lidaConversa;
  const { data: org } = lidaOrg;
  const papel = String((membro as { role?: unknown } | null)?.role ?? "");
  const atribuida = ((cv as { assigned_to_user_id?: string | null } | null)?.assigned_to_user_id) ?? null;
  const modo = ((org as { visibility_mode?: string | null } | null)?.visibility_mode) ?? null;
  const alcanca = cv !== null && (["manager", "admin"].includes(papel) || (papel === "agent" && veAConversa(modo, atribuida, pessoa.user_id)));
  return alcanca ? pessoa : { recusa: "sem_alcance", mensagem: "Você não tem acesso a esta conversa no CRM. Nada mudou." };
}

/** Identidade do pedido: a mesma confirmação dá sempre o mesmo id (repetir não cria outro). */
function pedidoIdDe(ctx: McpContext, codigo: string): string {
  const h = createHash("sha256").update(`c01:retorno-da-equipe:pedido:${ctx.organizationId}:${ctx.apiTokenId}:${codigo}`).digest("hex").split("");
  h[12] = "4";
  h[16] = "89ab"[parseInt(h[16]!, 16) & 3]!;
  const x = h.join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

type LinhaDoPedido = { id: string; enabled: boolean; cancelled_at: string | null; cancel_reason: string | null; last_error: string | null; next_run_at: string; payload: Record<string, unknown> | null };
async function linhasDoPedido(ctx: McpContext, contactId: string, filtro: { pedidoId: string } | { conversationId: string }): Promise<LinhaDoPedido[]> {
  // Pelo pedido, também a linha que o trocou: a troca reescreve a mesma linha e guarda o pedido em `substituidos`.
  const [onde, valor] =
    "pedidoId" in filtro
      ? [`(payload->'equipe'->>'pedido_id' = $3 or coalesce(payload->'equipe'->'substituidos', '[]'::jsonb) @> jsonb_build_array($3::text))`, filtro.pedidoId]
      : [`payload->'equipe'->>'conversation_id' = $3`, filtro.conversationId];
  const { rows } = await getRequestPool().query<LinhaDoPedido>(
    `/* c01:retorno-equipe:linhas */ select id, enabled, cancelled_at, cancel_reason, last_error, next_run_at, payload from cron_jobs
      where organization_id = $1 and contact_id = $2 and kind = 'at' and job_kind = 'followup_turn'
        and payload->>'source' = $4 and ${onde}
      order by created_at desc limit 20`,
    [ctx.organizationId, contactId, valor, ORIGEM_EQUIPE],
  );
  return rows;
}
const viva = (l: LinhaDoPedido) => l.enabled && l.cancelled_at === null;
const pedidoDa = (l: LinhaDoPedido | null | undefined) => pedidoDaEquipeSchema.safeParse(l?.payload?.equipe).data ?? null;

async function retornoVivo(ctx: McpContext, contactId: string): Promise<RetornoAgendado | null> {
  const r = await listaRetornosNoCrm(depsDe(ctx), { contactId }, { limite: 20 });
  return r.ok ? (r.retornos.find((x) => x.situacao === "agendado") ?? null) : null;
}

async function membros(ctx: McpContext) {
  const { data } = await ctx.supabase
    .from("user_organizations")
    .select("user_id, role")
    .eq("organization_id", ctx.organizationId)
    .is("revoked_at", null);
  const ids = (data ?? [])
    .filter((m) => ["agent", "manager", "admin"].includes(String(m.role)))
    .map((m) => String(m.user_id));
  const nomes = await resolveUserNames(ctx.supabase, ids);
  return ids.map((user_id) => ({ user_id, nome: nomes.get(user_id) ?? null }));
}

const motivoDe = (quem: string | null, o: string) => `Pedido de ${quem ?? "pessoa da equipe"}: ${o}`;

export const crmAgendarRetornoDaEquipe: McpToolDefinition<typeof inputShape> = {
  name: "crm_agendar_retorno_da_equipe",
  description:
    "Agenda UM retorno da Marina para UMA conversa, a pedido de quem está usando o Claude: no dia e hora pedidos a Marina " +
    "volta a falar com o cliente sobre o assunto informado. Opcionalmente, se o cliente aceitar com clareza, a conversa " +
    "passa para a pessoa nomeada; recusa, dúvida ou silêncio não passam a ninguém. Fora das 24 horas da última mensagem do " +
    "cliente só sai com modelo aprovado da Meta (informe `modelo`). Primeiro confirmar:false e mostre a prévia inteira " +
    "(contato, data e hora de Brasília, o que a Marina vai fazer, para quem passa). Só com o OK da pessoa, repita os mesmos " +
    "dados com confirmar:true e o código. Diga 'agendado' somente se a resposta trouxer etapa 'agendado'.",
  inputSchema: inputShape,
  category: "write",
  requiresRole: "agent",
  requiresScope: ESCOPO_RETORNO_DA_EQUIPE,
  redigirParaAuditoria: (a) => ({
    conversation_id: a.conversation_id,
    quando: a.quando,
    com_modelo: Boolean(a.modelo),
    com_passagem: Boolean(a.se_aceitar_passar_para),
    substituir: a.substituir,
    confirmar: a.confirmar,
  }),
  handler: async (input: Entrada, ctx) => {
    const quem = await pessoaComAlcance(ctx, input.conversation_id);
    if ("recusa" in quem) return { ...quem, nenhum_agendamento_realizado: true };
    const conversa = await conversaDe(ctx, input.conversation_id);
    if (!conversa) return nada("conversa_indisponivel", "Não consegui conferir esta conversa (grupo, contato bloqueado ou pessoal). Nada foi agendado.");
    // (C01, -c01.39) O retorno sai sozinho no horário: com a etiqueta "não chamar", nem nasce.
    if (await contatoNaoContatar(ctx.supabase, ctx.organizationId, conversa.contactId, conversa.tags))
      return nada("nao_contatar", "Este contato está marcado como não chamar: o retorno sairia sozinho. Nada foi agendado.");
    const prometido = new Date(input.quando);
    if (!Number.isFinite(+prometido)) return nada("instante_invalido", RECUSA_DO_AGENDADOR.instante_invalido!);
    // A mesma faixa que o agendador confere: a prévia não mostra um horário que a confirmação vai recusar.
    if (msAteAJanelaAbrir(JANELA_RETORNO_C01, prometido) !== null)
      return nada("horario_nao_permitido", `${RECUSA_DO_AGENDADOR.horario_nao_permitido} Nada foi agendado.`);
    const recebido = input.codigo_de_confirmacao?.toUpperCase() ?? "";

    // Confirmação repetida ou atrasada: o mesmo código é o mesmo pedido. Cancelado, trocado ou disparado,
    // não renasce. Ainda vivo, segue o caminho comum, que só diz "já agendado" com o pedido inteiro igual
    // (pessoa, conversa, modelo, texto, destino e hora) na conversa informada.
    if (input.confirmar && /^[A-F0-9]{16}$/.test(recebido)) {
      const pedidoId = pedidoIdDe(ctx, recebido);
      const linhas = await linhasDoPedido(ctx, conversa.contactId, { pedidoId });
      if (linhas.length > 0 && !linhas.some((l) => viva(l) && pedidoDa(l)?.pedido_id === pedidoId))
        return nada("pedido_encerrado", "Este pedido já foi cancelado, trocado ou disparado. Para marcar de novo, prepare um pedido novo. Nada foi agendado.");
    }

    let modelo: PedidoDaEquipe["modelo"] = null;
    let mensagemDoModelo: unknown = null;
    if (input.modelo) {
      const p = await preparar(
        { conversation_id: input.conversation_id, nome: input.modelo.nome, idioma: input.modelo.idioma, valores: input.modelo.valores, chave_de_envio: "retorno-da-equipe" },
        ctx,
      );
      if ("recusa" in p) return { ...p, nenhum_agendamento_realizado: true };
      modelo = {
        nome: p.modelo.name,
        idioma: p.modelo.language,
        valores: p.snapshot.valores,
        contrato: p.modelo.contract_hash,
        channel_session_id: p.sessao.id,
        conteudo: conteudoDoModelo(p.mensagem),
        destino: p.snapshot.destinatario ?? null,
      };
      mensagemDoModelo = p.mensagem;
    } else if (modoPelaJanela(conversa.ultimaDoLead, prometido) === "modelo") {
      return nada(
        "precisa_modelo",
        "Nesse horário já terão passado 24 horas da última mensagem do cliente, e o WhatsApp só deixa a Marina escrever com um " +
          "modelo aprovado pela Meta. Escolha um modelo (crm_listar_modelos_meta) e informe nome e valores, ou marque um horário " +
          "mais cedo. Nada foi agendado.",
      );
    }

    let alvo: { user_id: string; nome: string } | null = null;
    if (input.se_aceitar_passar_para) {
      const r = resolverPessoa(input.se_aceitar_passar_para, await membros(ctx));
      if (!r.ok)
        return {
          ...nada("pessoa_nao_encontrada", "Não achei uma única pessoa da equipe com esse nome. Use o nome completo de uma destas pessoas. Nada foi agendado."),
          pessoas_da_equipe: r.candidatos,
        };
      alvo = { user_id: r.pessoa.user_id, nome: r.pessoa.nome };
    }

    const agenteId = await marinaDaConversa(ctx, input.conversation_id, conversa.contactId, conversa.canal);
    if (!agenteId)
      return nada("marina_indisponivel", "A Marina não está atendendo esta conversa sozinha agora (pausada, em modo assistido ou sem agente). Nada foi agendado.");

    const motivo = motivoDe(quem.nome, input.o_que_perguntar);
    const existente = await retornoVivo(ctx, conversa.contactId);
    let doExistente: PedidoDaEquipe | null = null;
    if (existente) {
      // (C01, c01.38) A mensagem com hora marcada mora no mesmo lugar, mas é da equipe, pela tela.
      if (existente.origem === ORIGEM_AGENDADA)
        return nada("mensagem_agendada", `Este contato já tem uma mensagem agendada pela equipe para ${emBrasilia(existente.quando)}, no painel Acompanhamento da conversa. Cancele ou reprograme por lá antes de pedir este retorno. Nada foi agendado.`);
      if (existente.origem !== ORIGEM_EQUIPE)
        return nada("retorno_da_marina", `Este contato já tem um retorno marcado pela própria Marina para ${emBrasilia(existente.quando)}. Nada foi agendado.`);
      const { rows } = await getRequestPool().query<LinhaDoPedido>(
        `/* c01:retorno-equipe:existente */ select id, enabled, cancelled_at, cancel_reason, last_error, next_run_at, payload from cron_jobs
          where organization_id = $1 and id = $2`,
        [ctx.organizationId, existente.id],
      );
      doExistente = pedidoDa(rows[0]);
      if (!doExistente)
        return nada("retorno_alterado", RECUSA_DO_AGENDADOR.retorno_alterado!);
      if (doExistente.conversation_id !== input.conversation_id)
        return nada("retorno_noutra_conversa", `Este contato já tem um retorno pedido pela equipe noutra conversa, para ${emBrasilia(existente.quando)}. Cancele aquele, pela conversa dele, antes de pedir este. Nada foi agendado.`);
    }

    const pedidoBase: Omit<PedidoDaEquipe, "pedido_id" | "agendado_em"> = {
      conversation_id: input.conversation_id,
      pedido_por_user_id: quem.user_id,
      substitui_pedido_id: doExistente?.pedido_id ?? null,
      ...(doExistente ? { substituidos: [...(doExistente.substituidos ?? []), doExistente.pedido_id].slice(-50) } : {}),
      pedido_por_nome: quem.nome,
      o_que_perguntar: input.o_que_perguntar,
      transferir_para_user_id: alvo?.user_id ?? null,
      transferir_para_nome: alvo?.nome ?? null,
      modo: modelo ? "modelo" : "agente",
      agente_id: agenteId,
      modelo,
    };
    if (existente && doExistente) {
      const igual =
        mesmoPedido(doExistente, { ...pedidoBase, pedido_id: doExistente.pedido_id, agendado_em: doExistente.agendado_em }) &&
        existente.prometidoPara !== null && +new Date(existente.prometidoPara) === +prometido;
      if (igual)
        return { etapa: "agendado", ja_estava_agendado: true, retorno_id: existente.id, contato: { nome: conversa.nome, telefone: conversa.telefone }, quando_em_brasilia: emBrasilia(existente.quando) };
      if (!input.substituir)
        return nada("ja_existe_retorno", `Este contato já tem um retorno pedido pela equipe para ${emBrasilia(existente.quando)}. Para trocar, prepare de novo com substituir:true. Nada foi agendado.`);
    }

    // A prévia assina o pedido inteiro, o pedido que ele substitui e o último pedido desta conversa: qualquer
    // mudança no meio invalida o código, e remarcar o mesmo pedido depois de cancelado dá um código novo.
    const ultimo = pedidoDa((await linhasDoPedido(ctx, conversa.contactId, { conversationId: input.conversation_id }))[0])?.pedido_id ?? null;
    const estavel = [prometido.toISOString(), pedidoBase, existente?.id ?? null, ultimo];
    const janela = Math.floor(Date.now() / JANELA_MS);
    const codigo = (j: number) =>
      codigoDaPrevia({ organizationId: ctx.organizationId, apiTokenId: ctx.apiTokenId, wabaId: "-" }, { nome: "retorno", idioma: "-", categoria: "UTILITY" }, estavel, j, "c01:retorno-da-equipe:v2");
    const resumo = {
      contato: { nome: conversa.nome, telefone: conversa.telefone },
      quando_em_brasilia: emBrasilia(prometido.toISOString()),
      o_que_a_marina_faz: modelo
        ? `Envia o modelo aprovado "${modelo.nome}" com o texto abaixo e conversa a partir da resposta, sobre: "${input.o_que_perguntar}".`
        : `Escreve ao cliente sobre: "${input.o_que_perguntar}". Se o cliente responder depois das 24 horas, nada é enviado.`,
      ...(mensagemDoModelo ? { mensagem_do_modelo: mensagemDoModelo } : {}),
      se_o_cliente_aceitar: alvo
        ? `a Marina pergunta se o cliente quer falar com ${alvo.nome}; só com um sim a essa pergunta ela avisa e passa a conversa`
        : "a conversa segue com a Marina",
      se_recusar_ou_nao_responder: "a conversa não passa para ninguém",
      antes_de_enviar:
        "Na hora, nada é enviado se o cliente já comprou, se respondeu antes, se uma pessoa assumiu a conversa, se a Marina foi pausada, se o contato foi bloqueado, se o modelo mudou ou fora das 8h às 21h.",
      ...(existente ? { substitui_o_retorno_de: emBrasilia(existente.quando) } : {}),
    };
    if (!input.confirmar)
      return {
        etapa: "previa",
        nenhum_agendamento_realizado: true,
        pedido_por: quem.nome,
        ...resumo,
        codigo_de_confirmacao: codigo(janela),
        valido_ate: new Date((janela + 2) * JANELA_MS).toISOString(),
        proximo_passo: "Mostre a prévia inteira. Só depois do OK da pessoa, repita os mesmos dados com confirmar:true e este código.",
      };
    if (!/^[A-F0-9]{16}$/.test(recebido) || ![janela, janela - 1].some((j) => timingSafeEqual(Buffer.from(recebido), Buffer.from(codigo(j)))))
      return nada("previa_invalida", "A prévia venceu ou os dados mudaram. Prepare de novo e peça a confirmação.");

    const pedido: PedidoDaEquipe = { ...pedidoBase, pedido_id: pedidoIdDe(ctx, recebido), agendado_em: new Date().toISOString() };
    let r: Awaited<ReturnType<typeof agendaRetornoNoCrm>>;
    try {
      // O agendador grava só se a conversa pedida ainda é a atual do contato e, na troca, se o
      // pedido substituído é o da prévia: tudo sob a trava do contato, antes de qualquer escrita.
      r = await agendaRetornoNoCrm(depsDe(ctx), { contactId: conversa.contactId }, {
        motivo,
        prometidoPara: prometido.toISOString(),
        promessa: input.o_que_perguntar,
        contexto: null,
        source: ORIGEM_EQUIPE,
        equipe: pedido,
        ...(existente ? { substituirRetornoId: existente.id } : {}),
      });
    } catch (err) {
      if ((err as Error)?.message === CONVERSA_DIFERENTE)
        return nada("conversa_diferente", "O contato tem outra conversa em andamento. Abra a conversa mais recente e peça de novo. Nada foi agendado.");
      throw err;
    }
    if (!r.ok) return nada(r.codigo, `${RECUSA_DO_AGENDADOR[r.codigo] ?? "O retorno não foi agendado."} Nada foi agendado.`);
    const relido = (await linhasDoPedido(ctx, conversa.contactId, { pedidoId: pedido.pedido_id })).find((l) => viva(l) && pedidoDa(l)?.pedido_id === pedido.pedido_id);
    if (!relido || relido.id !== r.retorno.id)
      return nada("nao_confirmado", "Não consegui confirmar o retorno depois de gravar. Confira a conversa antes de dizer que ficou agendado.");
    return {
      etapa: "agendado",
      retorno_id: relido.id,
      contato: { nome: conversa.nome, telefone: conversa.telefone },
      quando_em_brasilia: emBrasilia(relido.next_run_at),
      se_o_cliente_aceitar: resumo.se_o_cliente_aceitar,
      ...(r.substituiu ? { substituiu_o_de: emBrasilia(r.substituiu.quando) } : {}),
    };
  },
};

const cancelarShape = {
  conversation_id: z.string().uuid().describe("A conversa cujo retorno pedido pela equipe deve ser desmarcado."),
};

export const crmCancelarRetornoDaEquipe: McpToolDefinition<typeof cancelarShape> = {
  name: "crm_cancelar_retorno_da_equipe",
  description:
    "Desmarca o retorno que a equipe pediu para esta conversa, sem enviar nada, e desfaz a passagem combinada. " +
    "Não mexe em retorno marcado pela própria Marina. Diga 'cancelado' só se a resposta trouxer etapa 'cancelado'.",
  inputSchema: cancelarShape,
  category: "write",
  requiresRole: "agent",
  requiresScope: ESCOPO_RETORNO_DA_EQUIPE,
  handler: async (input, ctx) => {
    const quem = await pessoaComAlcance(ctx, input.conversation_id);
    if ("recusa" in quem) return quem;
    const conversa = await conversaDe(ctx, input.conversation_id);
    if (!conversa) return { recusa: "conversa_indisponivel", mensagem: "Não consegui conferir esta conversa. Nada mudou." };
    const pool = getRequestPool();
    // Mesma trava do disparo: ou o cancelamento entra antes do envio (e o envio desiste), ou espera o
    // envio terminar e conta a verdade a partir do recibo.
    const feito = await comTravaDeEfeito(pool, `callback:${ctx.organizationId}:${conversa.contactId}`, async (trava) => {
      await trava.conferir();
      const linhas = await linhasDoPedido(ctx, conversa.contactId, { conversationId: input.conversation_id });
      const ultima = linhas[0];
      const pedido = pedidoDa(ultima);
      if (!ultima || !pedido) return { etapa: "nada_a_cancelar" as const };
      const motivo = `Cancelado por ${quem.nome ?? "pessoa da equipe"}`;
      const vivaDoPedido = linhas.find((l) => viva(l) && pedidoDa(l)?.pedido_id === pedido.pedido_id);
      let cancelouAntes = false;
      if (vivaDoPedido) {
        const c = await cancelaRetornoNoCrm(depsDe(ctx), vivaDoPedido.id, { motivo });
        cancelouAntes = c.ok;
      }
      if (!cancelouAntes) {
        // Já disparou (ou disparando): a marca de cancelado no pedido barra o envio no último ponto.
        await trava.db.query(
          `/* c01:retorno-equipe:cancelar-disparado */ update cron_jobs set cancel_reason = coalesce(cancel_reason, $4), updated_at = now()
            where organization_id = $1 and contact_id = $2 and payload->'equipe'->>'pedido_id' = $3`,
          [ctx.organizationId, conversa.contactId, pedido.pedido_id, motivo.slice(0, 200)],
        );
      }
      await tirarMarcaDoRetorno(trava.db, { organizationId: ctx.organizationId, conversationId: input.conversation_id }, pedido.pedido_id);
      const { rows: jobs } = await trava.db.query<{ id: string; status: string; attempts: number }>(
        `/* c01:retorno-equipe:job-do-pedido */ select id, status, attempts from job_queue
          where organization_id = $1 and contact_id = $2 and payload->'equipe'->>'pedido_id' = $3 order by created_at desc limit 5`,
        [ctx.organizationId, conversa.contactId, pedido.pedido_id],
      );
      let enviadoEm: string | null = null;
      for (const j of jobs) enviadoEm ??= await reciboDoEnvio(trava.db, { organizationId: ctx.organizationId, conversationId: input.conversation_id }, j.id);
      // Sem recibo, "nenhum envio" só quando é certo: cancelou antes do disparo, o disparo está na fila e
      // nunca foi pego (a marca de cancelado o barra) ou terminou registrado como não enviado. A fila
      // devolve a "pending" a tentativa que falhou, com o envio incerto: essa não conta como "nem começou".
      const doPedido = linhas.filter((l) => pedidoDa(l)?.pedido_id === pedido.pedido_id);
      const nuncaPego = jobs.length > 0 && jobs.every((j) => j.status === "pending" && Number(j.attempts) === 0);
      const emCurso = jobs.some((j) => j.status === "running" || (j.status === "pending" && Number(j.attempts) > 0));
      // Já desmarcado antes do disparo (linha cancelada e nada na fila): cancelar de novo não diz que algo saiu.
      const jaDesmarcado = jobs.length === 0 && doPedido.length > 0 && doPedido.every((l) => l.cancelled_at !== null);
      const naoSaiu = cancelouAntes || nuncaPego || jaDesmarcado || (!emCurso && doPedido.every((l) => l.last_error?.startsWith("nao_enviado:")));
      return { etapa: "ok" as const, enviadoEm, naoSaiu, quando: ultima.next_run_at };
    });
    if (feito.ocupado)
      return { recusa: "em_envio", mensagem: "O retorno está saindo neste instante. Espere um minuto e peça de novo para ver o que aconteceu." };
    const r = feito.resultado;
    if (r.etapa === "nada_a_cancelar") return { etapa: "nada_a_cancelar", mensagem: "Não há retorno pedido pela equipe para esta conversa." };
    if (r.enviadoEm)
      return {
        etapa: "ja_enviado",
        contato: { nome: conversa.nome },
        enviado_em_brasilia: emBrasilia(r.enviadoEm),
        mensagem: "A mensagem do retorno já tinha saído. Desfiz só a passagem combinada: a conversa não passa a ninguém por causa deste pedido.",
      };
    if (r.naoSaiu)
      return { etapa: "cancelado", contato: { nome: conversa.nome }, era_para: emBrasilia(r.quando), nenhum_envio_realizado: true };
    return {
      etapa: "cancelado_sem_confirmacao_do_envio",
      contato: { nome: conversa.nome },
      mensagem: "Desmarquei, mas o disparo já tinha começado. Confira a conversa para ver se a mensagem saiu.",
    };
  },
};
