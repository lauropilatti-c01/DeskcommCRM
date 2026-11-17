/**
 * (C01, -c01.34) Retorno pedido pela EQUIPE, pelo Claude da pessoa: uma conversa, um retorno.
 * Concessão individual `followups:person` (o servidor nem lista sem ela); o agente é recusado.
 * Regras do disparo e da passagem combinada: `lib/followup/retorno-da-equipe.ts`.
 */
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { JANELA_RETORNO_C01 } from "@/lib/followup/c01-retorno";
import {
  ESCOPO_RETORNO_DA_EQUIPE,
  MARCA_DO_RETORNO,
  ORIGEM_EQUIPE,
  modoPelaJanela,
  resolverPessoa,
  type PedidoDaEquipe,
} from "@/lib/followup/retorno-da-equipe";
import {
  agendaRetornoNoCrm,
  cancelaRetornoNoCrm,
  listaRetornosNoCrm,
  type DepsDoRetorno,
} from "@/lib/followup/retorno-crm";
import type { RetornoAgendado } from "@/lib/followup/retorno";
import type { McpContext, McpToolDefinition } from "../types";
import { resolveUserNames } from "./_users";
import { preparar } from "./enviar-modelo-meta";
import { codigoDaPrevia, pessoaOuRecusa } from "./modelos-meta";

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
  retorno_alterado: "O retorno que existia mudou enquanto você confirmava. Prepare de novo.",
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
    .select("id, display_name, phone_number, is_blocked, is_personal, is_anonymized")
    .eq("organization_id", ctx.organizationId)
    .eq("id", cv.contact_id)
    .maybeSingle();
  if (!c || c.is_blocked || c.is_personal || c.is_anonymized) return null;
  return {
    contactId: c.id as string,
    nome: (c.display_name as string | null) ?? null,
    telefone: (c.phone_number as string | null) ?? null,
    ultimaDoLead: (cv.last_inbound_at as string | null) ?? null,
  };
}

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
    const quem = await pessoaOuRecusa(ctx, ESCOPO_RETORNO_DA_EQUIPE);
    if ("recusa" in quem) return { ...quem, nenhum_agendamento_realizado: true };
    const conversa = await conversaDe(ctx, input.conversation_id);
    if (!conversa) return nada("conversa_indisponivel", "Não consegui conferir esta conversa (grupo, contato bloqueado ou pessoal). Nada foi agendado.");
    const prometido = new Date(input.quando);
    if (!Number.isFinite(+prometido)) return nada("instante_invalido", RECUSA_DO_AGENDADOR.instante_invalido!);

    let modelo: PedidoDaEquipe["modelo"] = null;
    let mensagemDoModelo: unknown = null;
    if (input.modelo) {
      const p = await preparar(
        { conversation_id: input.conversation_id, nome: input.modelo.nome, idioma: input.modelo.idioma, valores: input.modelo.valores, chave_de_envio: "retorno-da-equipe" },
        ctx,
      );
      if ("recusa" in p) return { ...p, nenhum_agendamento_realizado: true };
      modelo = { nome: p.modelo.name, idioma: p.modelo.language, valores: p.snapshot.valores, contrato: p.modelo.contract_hash, channel_session_id: p.sessao.id };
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

    const motivo = motivoDe(quem.nome, input.o_que_perguntar);
    const existente = await retornoVivo(ctx, conversa.contactId);
    if (existente) {
      if (existente.origem !== ORIGEM_EQUIPE)
        return nada("retorno_da_marina", `Este contato já tem um retorno marcado pela própria Marina para ${emBrasilia(existente.quando)}. Nada foi agendado.`);
      const igual = existente.motivo === motivo && existente.prometidoPara !== null && +new Date(existente.prometidoPara) === +prometido;
      if (igual)
        return { etapa: "agendado", ja_estava_agendado: true, retorno_id: existente.id, contato: { nome: conversa.nome, telefone: conversa.telefone }, quando_em_brasilia: emBrasilia(existente.quando) };
      if (!input.substituir)
        return nada("ja_existe_retorno", `Este contato já tem um retorno pedido pela equipe para ${emBrasilia(existente.quando)}. Para trocar, prepare de novo com substituir:true. Nada foi agendado.`);
    }

    const estavel = [input.conversation_id, prometido.toISOString(), input.o_que_perguntar, alvo?.user_id ?? null, modelo, existente?.id ?? null];
    const janela = Math.floor(Date.now() / JANELA_MS);
    const codigo = (j: number) =>
      codigoDaPrevia({ organizationId: ctx.organizationId, apiTokenId: ctx.apiTokenId, wabaId: "-" }, { nome: "retorno", idioma: "-", categoria: "UTILITY" }, estavel, j, "c01:retorno-da-equipe:v1");
    const resumo = {
      contato: { nome: conversa.nome, telefone: conversa.telefone },
      quando_em_brasilia: emBrasilia(prometido.toISOString()),
      o_que_a_marina_faz: modelo
        ? `Envia o modelo aprovado "${modelo.nome}" com o texto abaixo e conversa a partir da resposta, sobre: "${input.o_que_perguntar}".`
        : `Escreve ao cliente sobre: "${input.o_que_perguntar}". Se o cliente responder depois das 24 horas, nada é enviado.`,
      ...(mensagemDoModelo ? { mensagem_do_modelo: mensagemDoModelo } : {}),
      se_o_cliente_aceitar: alvo ? `a conversa passa para ${alvo.nome}` : "a conversa segue com a Marina",
      se_recusar_ou_nao_responder: "a Marina agradece e encerra; a conversa não passa para ninguém",
      antes_de_enviar:
        "Na hora, nada é enviado se o cliente já comprou, se respondeu antes, se uma pessoa assumiu a conversa, se o contato foi bloqueado ou fora das 8h às 21h.",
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
    const recebido = input.codigo_de_confirmacao?.toUpperCase() ?? "";
    if (!/^[A-F0-9]{16}$/.test(recebido) || ![janela, janela - 1].some((j) => timingSafeEqual(Buffer.from(recebido), Buffer.from(codigo(j)))))
      return nada("previa_invalida", "A prévia venceu ou os dados mudaram. Prepare de novo e peça a confirmação.");

    const pedido: PedidoDaEquipe = {
      pedido_por_nome: quem.nome,
      o_que_perguntar: input.o_que_perguntar,
      transferir_para_user_id: alvo?.user_id ?? null,
      transferir_para_nome: alvo?.nome ?? null,
      modo: modelo ? "modelo" : "agente",
      modelo,
      agendado_em: new Date().toISOString(),
    };
    const r = await agendaRetornoNoCrm(depsDe(ctx), { contactId: conversa.contactId }, {
      motivo,
      prometidoPara: prometido.toISOString(),
      promessa: input.o_que_perguntar,
      contexto: null,
      source: ORIGEM_EQUIPE,
      equipe: pedido,
      ...(existente ? { substituirRetornoId: existente.id } : {}),
    });
    if (!r.ok) return nada(r.codigo, `${RECUSA_DO_AGENDADOR[r.codigo] ?? "O retorno não foi agendado."} Nada foi agendado.`);

    // O agendador ancora na conversa vigente do contato; se não for a pedida, desfaz em vez de escrever noutra.
    const { data: job } = await ctx.supabase
      .from("cron_jobs")
      .select("payload")
      .eq("organization_id", ctx.organizationId)
      .eq("id", r.retorno.id)
      .maybeSingle();
    const naConversa = (job?.payload as { conversation_id?: string } | null)?.conversation_id;
    if (naConversa !== input.conversation_id) {
      await cancelaRetornoNoCrm(depsDe(ctx), r.retorno.id, { motivo: "Conversa diferente da pedida; desfeito na hora" });
      return nada("conversa_diferente", "O contato tem outra conversa em andamento; o retorno foi desfeito na hora. Abra a conversa mais recente e peça de novo.");
    }
    const relido = await retornoVivo(ctx, conversa.contactId);
    if (relido?.id !== r.retorno.id)
      return nada("nao_confirmado", "Não consegui confirmar o retorno depois de gravar. Confira a conversa antes de dizer que ficou agendado.");
    return {
      etapa: "agendado",
      retorno_id: relido.id,
      contato: { nome: conversa.nome, telefone: conversa.telefone },
      quando_em_brasilia: emBrasilia(relido.quando),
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
    const quem = await pessoaOuRecusa(ctx, ESCOPO_RETORNO_DA_EQUIPE);
    if ("recusa" in quem) return quem;
    const conversa = await conversaDe(ctx, input.conversation_id);
    if (!conversa) return { recusa: "conversa_indisponivel", mensagem: "Não consegui conferir esta conversa. Nada mudou." };
    // A passagem combinada sai junto: depois do cancelamento a Marina não passa a conversa a ninguém.
    await getRequestPool().query(
      `/* c01:retorno-equipe:cancelar-marca */ update conversations set metadata = metadata - $3
        where organization_id = $1 and id = $2 and metadata ? $3`,
      [ctx.organizationId, input.conversation_id, MARCA_DO_RETORNO],
    );
    const vivo = await retornoVivo(ctx, conversa.contactId);
    if (!vivo || vivo.origem !== ORIGEM_EQUIPE) return { etapa: "nada_a_cancelar", mensagem: "Não há retorno pedido pela equipe marcado para este contato." };
    const r = await cancelaRetornoNoCrm(depsDe(ctx), vivo.id, { motivo: `Cancelado por ${quem.nome ?? "pessoa da equipe"}` });
    if (!r.ok && r.codigo !== "ja_encerrado") return { recusa: r.codigo, mensagem: "Não consegui cancelar. Confira a conversa." };
    const depois = await retornoVivo(ctx, conversa.contactId);
    if (depois?.id === vivo.id) return { recusa: "nao_confirmado", mensagem: "O retorno continua marcado. Confira a conversa." };
    return { etapa: "cancelado", contato: { nome: conversa.nome }, era_para: emBrasilia(vivo.quando), nenhum_envio_realizado: true };
  },
};
