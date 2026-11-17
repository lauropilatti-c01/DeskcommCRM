/**
 * (C01) Modelos da Meta (WhatsApp oficial) pelo Claude das atendentes: listar, consultar o estado e criar
 * modelo de TEXTO. Nada aqui envia mensagem a ninguém.
 *
 * Só pessoa, pela chave dela: o catálogo marca `apenasHumano` (o agente publicado não recebe as
 * ferramentas), o handler recusa chave de agente e exige o vínculo `pessoa:` gravado na chave pelo
 * administrador — o mesmo de `crm_comercial_consultar`. A auditoria do MCP registra cada chamada com a
 * chave; a pessoa volta no resultado.
 *
 * Criar é em dois passos, sem tabela nova: a prévia devolve o texto exato e um código assinado com o
 * segredo do servidor, ligado ao conteúdo, à empresa, à chave, à conta e à hora; só o mesmo conteúdo, com
 * o mesmo código, vai para a Meta. O código prova que a prévia foi emitida por este servidor — não que a
 * pessoa a leu: isso fica com a instrução da ferramenta ao modelo e com a pessoa. Escopo próprio
 * (`meta_templates:write`), fora de `mcp:write`: quem pode agir no CRM não ganha isto por tabela.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { pessoaDaChave } from "@/lib/comercial-operacoes/consultas";
import { resolveMetaCreds } from "@/lib/channels/meta/credentials";
import { metaSessionForOrg } from "@/lib/channels/meta/session";
import { deriveTemplateContract, describeAddress } from "@/lib/channels/meta/template-contract";
import {
  CATEGORIAS_DE_TEXTO,
  LIMITES,
  consultarNaMeta,
  criarNaMeta,
  erroRedigido,
  gravarNoEspelho,
  linhaDoEspelho,
  validarRascunho,
  type ContaMeta,
  type RascunhoDeTexto,
} from "@/lib/channels/meta/template-management";
import { META_TEMPLATE_STATUS } from "@/lib/channels/meta/template-sync";
import type { McpContext, McpToolDefinition } from "../types";

export const ESCOPO_CRIAR_MODELO_META = "meta_templates:write";

const ESTADO_EM_PORTUGUES: Record<string, string> = {
  APPROVED: "aprovado",
  PENDING: "em análise pela Meta",
  REJECTED: "recusado pela Meta",
  PAUSED: "pausado pela Meta",
  DISABLED: "desativado",
  IN_APPEAL: "em recurso",
  PENDING_DELETION: "sendo apagado",
};

type Recusa = { recusa: string; mensagem: string; nenhum_envio_realizado: true };

const recusa = (codigo: string, mensagem: string): Recusa => ({ recusa: codigo, mensagem, nenhum_envio_realizado: true });

/** Só pessoa, com a chave ligada a ela. Devolve a pessoa ou a recusa pronta. */
export async function pessoaOuRecusa(ctx: McpContext, concessao: "meta_templates:write" | "meta_templates:send" | "followups:person" = ESCOPO_CRIAR_MODELO_META): Promise<{ nome: string | null } | Recusa> {
  const assunto = concessao === "followups:person" ? "O retorno pedido pela equipe" : "Modelos da Meta";
  // `requiresRole` não separa: o agente (ai_operator) fica acima de agent.
  if (ctx.actor.type === "ai_agent" || ctx.role === "ai_operator") {
    return recusa("so_pessoa", `${assunto}: é da equipe, pelo Claude de cada pessoa. O agente de atendimento não usa.`);
  }
  const pessoa = await pessoaDaChave(ctx.supabase, ctx.organizationId, ctx.apiTokenId);
  if (pessoa) return { nome: pessoa.nome };
  // Chave pessoal sem nenhum `pessoa:` (o vínculo muda o padrão da fila comercial do dono): vale só com a concessão
  // individual da operação (criar ou enviar), gravada pelo roteiro; aparece o nome da chave. Vínculo
  // recusado acima (pessoa inativa, dois vínculos) continua recusado: a concessão não o recupera.
  const { data: chave } = await ctx.supabase
    .from("api_tokens")
    .select("name, scopes")
    .eq("organization_id", ctx.organizationId)
    .eq("id", ctx.apiTokenId)
    .is("revoked_at", null)
    .maybeSingle();
  const escopos: unknown[] = Array.isArray(chave?.scopes) ? chave.scopes : [];
  const temVinculo = escopos.some((e) => typeof e === "string" && e.startsWith("pessoa:"));
  if (!temVinculo && escopos.includes(concessao) && !escopos.includes("actor:ai_agent") && !escopos.includes("role:ai_operator")) {
    return { nome: typeof chave?.name === "string" ? chave.name : null };
  }
  return recusa(
    "chave_sem_pessoa",
    `Esta chave não está ligada a uma pessoa da equipe nem tem a permissão para isto (${assunto.toLowerCase()}). Peça ao administrador.`,
  );
}

async function contaOuRecusa(ctx: McpContext): Promise<ContaMeta | Recusa> {
  const sessao = await metaSessionForOrg(ctx.organizationId);
  if (!sessao?.wabaId || !sessao.phoneNumberId) {
    return recusa("sem_canal_oficial", "A empresa não tem o WhatsApp oficial da Meta conectado.");
  }
  const creds = await resolveMetaCreds(ctx.supabase, {
    organizationId: ctx.organizationId,
    phoneNumberId: sessao.phoneNumberId,
  });
  if (!creds) return recusa("sem_credencial", "A conexão oficial está sem a chave da Meta. Avise o administrador.");
  return {
    organizationId: ctx.organizationId,
    channelSessionId: sessao.id,
    wabaId: sessao.wabaId,
    token: creds.token,
    graphVersion: creds.graphVersion,
  };
}

const ehRecusa = (v: object): v is Recusa => "recusa" in v;

interface Componente {
  type?: string;
  format?: string;
  text?: string;
  buttons?: Array<{ type?: string; text?: string }>;
}

function resumoDoModelo(row: {
  name: string;
  language: string;
  status: string;
  category: string | null;
  rejected_reason: string | null;
  quality_score: string | null;
  parameter_format: string;
  components: unknown;
  synced_at: string;
}) {
  const comps = (Array.isArray(row.components) ? row.components : []) as Componente[];
  const achar = (tipo: string) => comps.find((c) => String(c.type ?? "").toUpperCase() === tipo);
  const cabecalho = achar("HEADER");
  const formato = String(cabecalho?.format ?? "").toUpperCase();
  const contrato = deriveTemplateContract({
    name: row.name,
    language: row.language,
    parameter_format: row.parameter_format,
    components: row.components as never,
  });
  return {
    nome: row.name,
    idioma: row.language,
    estado: row.status,
    estado_em_portugues: ESTADO_EM_PORTUGUES[row.status] ?? row.status,
    categoria: row.category,
    motivo_da_recusa: row.rejected_reason,
    qualidade: row.quality_score,
    cabecalho: !cabecalho ? null : formato === "TEXT" || formato === "" ? { texto: cabecalho.text ?? "" } : { midia: formato },
    corpo: achar("BODY")?.text ?? "",
    rodape: achar("FOOTER")?.text ?? null,
    botoes: (achar("BUTTONS")?.buttons ?? []).map((b) => ({ tipo: b.type ?? "", texto: b.text ?? "" })),
    variaveis: contrato.slots.map((s) => ({ marca: s.key, onde: describeAddress(s.address), espera: s.expects })),
    sincronizado_em: row.synced_at,
  };
}

const JANELA_MS = 30 * 60 * 1000;

let segredoDoProcesso: string | null = null;
function segredo(): string {
  const s = process.env.INTERNAL_SECRET ?? "";
  if (s.length >= 16) return s;
  // shortcut: sem INTERNAL_SECRET (a produção o exige em lib/env.ts), a chave é do processo e o código vence ao reiniciar.
  return (segredoDoProcesso ??= randomBytes(32).toString("hex"));
}

/** Código assinado (HMAC com o segredo do servidor) do conteúdo exato, da chave e da janela de 30 min. */
export function codigoDaPrevia(
  base: { organizationId: string; apiTokenId: string; wabaId: string },
  r: Pick<RascunhoDeTexto, "nome" | "idioma" | "categoria">,
  componentes: unknown[],
  janela: number,
  dominio = "c01:modelo-meta:previa:v1",
): string {
  return createHmac("sha256", segredo())
    .update(
      JSON.stringify([dominio, base.organizationId, base.apiTokenId, base.wabaId, r.nome, r.idioma, r.categoria, componentes, janela]),
    )
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();
}

// Formato antes de comparar: texto com acento tem mais bytes que caracteres, e timingSafeEqual lança com tamanhos diferentes.
const mesmoCodigo = (a: string, b: string) => /^[0-9A-F]{16}$/.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function textoComExemplos(corpo: string, exemplos: string[]): string {
  return corpo.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n: string) => exemplos[Number(n) - 1] ?? m);
}

const listarShape = {
  estado: z.enum(META_TEMPLATE_STATUS).optional().describe("Filtra pelo estado na Meta. Ex.: APPROVED para os que já podem ser enviados."),
  nome: z.string().trim().min(1).max(LIMITES.nome).optional().describe("Parte do nome do modelo."),
  conferir_na_meta: z
    .boolean()
    .default(false)
    .describe("Com `nome` exato e `idioma`: consulta o estado AGORA na Meta (a lista vem da última sincronização)."),
  idioma: z.string().trim().default("pt_BR"),
  limite: z.number().int().min(1).max(100).default(50),
};

export const crmListarModelosMeta: McpToolDefinition<typeof listarShape> = {
  name: "crm_listar_modelos_meta",
  description:
    "Lista os modelos de mensagem da Meta (WhatsApp oficial) da empresa: nome, idioma, estado (aprovado, " +
    "em análise, recusado), categoria, motivo da recusa, texto, variáveis e mídia do cabeçalho. NÃO são as " +
    "respostas prontas do CRM (essas estão em crm_list_message_templates). Só modelo APPROVED pode ser enviado " +
    "fora das 24 h. A lista vem da última sincronização; para saber o estado de um modelo agora, passe o `nome` " +
    "exato com `conferir_na_meta: true`. Só lê; não envia nada.",
  inputSchema: listarShape,
  category: "read",
  requiresRole: "agent",
  requiresScope: "mcp:read",
  handler: async (input, ctx) => {
    const pessoa = await pessoaOuRecusa(ctx);
    if (ehRecusa(pessoa)) return pessoa;

    let consulta = ctx.supabase
      .from("meta_templates")
      .select("name, language, status, category, rejected_reason, quality_score, parameter_format, components, synced_at")
      .eq("organization_id", ctx.organizationId)
      .order("name")
      .limit(input.limite);
    if (input.estado) consulta = consulta.eq("status", input.estado);
    if (input.nome) consulta = consulta.ilike("name", `%${input.nome.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    const { data, error } = await consulta;
    if (error) return recusa("leitura_falhou", `Não consegui ler os modelos: ${error.message}`);
    const modelos = (data ?? []).map(resumoDoModelo);

    let na_meta: unknown;
    if (input.conferir_na_meta) {
      if (!input.nome) return recusa("falta_nome", "Para conferir na Meta, diga o nome exato do modelo.");
      const conta = await contaOuRecusa(ctx);
      if (ehRecusa(conta)) return conta;
      try {
        const agora = await consultarNaMeta(conta, input.nome, input.idioma);
        na_meta = agora
          ? {
              existe: true,
              estado: agora.linha.status,
              estado_em_portugues: ESTADO_EM_PORTUGUES[agora.linha.status] ?? agora.linha.status,
              categoria: agora.linha.category,
              motivo_da_recusa: agora.linha.rejected_reason,
            }
          : { existe: false };
      } catch (err) {
        na_meta = { conferencia_falhou: erroRedigido(err, conta) };
      }
    }
    return { pessoa: pessoa.nome, total: modelos.length, modelos, ...(na_meta !== undefined ? { na_meta } : {}) };
  },
};

const criarShape = {
  nome: z.string().trim().min(1).max(LIMITES.nome).describe("Só minúsculas sem acento, números e _. Ex.: retomada_preco_petrobras"),
  idioma: z.string().trim().default("pt_BR"),
  categoria: z.enum(CATEGORIAS_DE_TEXTO).describe("MARKETING para oferta e retomada; UTILITY para aviso de algo que a pessoa já pediu."),
  corpo: z.string().min(1).max(LIMITES.corpo).describe("Texto da mensagem. Variáveis como {{1}}, {{2}}…, nunca no começo nem no fim."),
  exemplos: z.array(z.string().max(200)).max(20).default([]).describe("Um exemplo por variável, na ordem. A Meta usa para revisar."),
  cabecalho: z.string().max(LIMITES.cabecalho).optional().describe("Título curto opcional, sem variável."),
  rodape: z.string().max(LIMITES.rodape).optional().describe("Linha final opcional, sem variável."),
  confirmar: z.boolean().default(false).describe("false = só a prévia. true = envia para a Meta; exige o código da prévia."),
  codigo_de_confirmacao: z.string().trim().max(20).optional(),
};

export const crmCriarModeloMeta: McpToolDefinition<typeof criarShape> = {
  name: "crm_criar_modelo_meta",
  description:
    "Cria um modelo de mensagem de TEXTO na Meta (WhatsApp oficial) e o envia para a aprovação dela. NÃO envia " +
    "mensagem a nenhum cliente. Dois passos: (1) chame com `confirmar: false` e MOSTRE à pessoa a prévia inteira " +
    "(nome, categoria, texto e o texto com os exemplos); (2) só depois que ELA disser que pode enviar para a Meta, " +
    "chame de novo com o MESMO conteúdo, `confirmar: true` e o `codigo_de_confirmacao` da prévia. Mudou uma " +
    "vírgula, faça nova prévia. A Meta leva de minutos a dias; o estado se consulta em crm_listar_modelos_meta " +
    "com `conferir_na_meta: true`. Se o resultado vier `incerto` ou `nao_localizado`, NÃO repita: consulte o estado antes.",
  inputSchema: criarShape,
  category: "write",
  requiresRole: "agent",
  requiresScope: ESCOPO_CRIAR_MODELO_META,
  handler: async (input, ctx) => {
    const pessoa = await pessoaOuRecusa(ctx);
    if (ehRecusa(pessoa)) return pessoa;

    const rascunho: RascunhoDeTexto = {
      nome: input.nome,
      idioma: input.idioma,
      categoria: input.categoria,
      corpo: input.corpo,
      exemplos: input.exemplos,
      ...(input.cabecalho !== undefined ? { cabecalho: input.cabecalho } : {}),
      ...(input.rodape !== undefined ? { rodape: input.rodape } : {}),
    };
    const v = validarRascunho(rascunho);
    if (!v.ok) return { ...recusa("rascunho_invalido", "Ajuste antes de enviar para a Meta."), erros: v.erros };

    const conta = await contaOuRecusa(ctx);
    if (ehRecusa(conta)) return conta;
    const base = { organizationId: ctx.organizationId, apiTokenId: ctx.apiTokenId, wabaId: conta.wabaId };
    const janela = Math.floor(Date.now() / JANELA_MS);

    if (!input.confirmar) {
      let ja_existe: unknown = null;
      try {
        const antes = await consultarNaMeta(conta, rascunho.nome, rascunho.idioma);
        if (antes) ja_existe = { estado: antes.linha.status, estado_em_portugues: ESTADO_EM_PORTUGUES[antes.linha.status] ?? antes.linha.status };
      } catch {
        ja_existe = null; // a criação confere de novo antes de enviar
      }
      return {
        pessoa: pessoa.nome,
        etapa: "previa",
        nenhum_envio_realizado: true,
        ja_existe_na_meta: ja_existe,
        previa: {
          nome: rascunho.nome,
          idioma: rascunho.idioma,
          categoria: rascunho.categoria,
          cabecalho: rascunho.cabecalho ?? null,
          corpo: rascunho.corpo.trim(),
          rodape: rascunho.rodape ?? null,
          como_chega_com_os_exemplos: textoComExemplos(rascunho.corpo.trim(), rascunho.exemplos),
        },
        codigo_de_confirmacao: codigoDaPrevia(base, rascunho, v.componentes, janela),
        validade: "30 a 60 minutos, só para este conteúdo e esta chave",
        proximo_passo: "Mostre a prévia à pessoa. Só com o OK dela, chame de novo com confirmar: true e este código.",
      };
    }

    const recebido = (input.codigo_de_confirmacao ?? "").toUpperCase();
    const aceitos = [janela, janela - 1].map((j) => codigoDaPrevia(base, rascunho, v.componentes, j));
    if (!aceitos.some((c) => mesmoCodigo(c, recebido))) {
      return recusa(
        "previa_diferente_ou_vencida",
        "O conteúdo não é o da prévia confirmada ou o código venceu. Faça a prévia de novo e mostre à pessoa.",
      );
    }

    let r: Awaited<ReturnType<typeof criarNaMeta>>;
    try {
      r = await criarNaMeta(conta, rascunho, v.componentes);
    } catch (err) {
      // A consulta de antes falhou: nada foi enviado.
      return recusa("conferencia_falhou", `Não consegui ler a conta na Meta; nada foi enviado. ${erroRedigido(err, conta)}`);
    }
    let espelho: string | null = null;
    if (r.desfecho === "criado") {
      // Confirmado pela consulta: a linha da Meta; confirmado pelo envio: o que foi enviado.
      const linha = r.linha ?? linhaDoEspelho(conta, rascunho, v.componentes, r.status, r.categoria);
      espelho = await gravarNoEspelho(ctx.supabase, { ...linha, channel_session_id: conta.channelSessionId });
    } else if (r.desfecho === "ja_existia") {
      espelho = await gravarNoEspelho(ctx.supabase, { ...r.linha, channel_session_id: conta.channelSessionId });
    }
    const comum = { pessoa: pessoa.nome, nenhum_envio_a_cliente: true, nome: rascunho.nome, idioma: rascunho.idioma };
    switch (r.desfecho) {
      case "criado":
      case "ja_existia":
        return {
          ...comum,
          desfecho: r.desfecho,
          estado: r.status,
          estado_em_portugues: ESTADO_EM_PORTUGUES[r.status] ?? r.status,
          categoria: r.categoria,
          ...(r.desfecho === "ja_existia"
            ? {
                motivo_da_recusa: r.motivoDaRecusa,
                conteudo_diferente_do_pedido: r.conteudoDiferente,
                ...(r.conteudoDiferente
                  ? { mensagem: "Já existe um modelo com este nome e idioma, com outro texto. A lista do CRM mostra o texto que está na Meta; para o seu texto, escolha outro nome." }
                  : {}),
              }
            : {}),
          lista_atualizada: espelho === null,
          ...(espelho ? { aviso: "A Meta tem o modelo, mas a lista do CRM não atualizou; sincronize os modelos na tela." } : {}),
        };
      case "recusado_pela_meta":
        return { ...comum, desfecho: r.desfecho, mensagem: r.mensagem };
      case "nao_localizado":
      case "incerto":
        return {
          ...comum,
          desfecho: r.desfecho,
          mensagem: r.mensagem,
          proximo_passo: "Não repita. Consulte com crm_listar_modelos_meta (nome exato, conferir_na_meta: true).",
        };
    }
  },
};
