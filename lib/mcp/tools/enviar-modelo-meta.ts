/** Envio individual, pela pessoa no Claude, de um modelo aprovado. Reusa o envio do Inbox. */
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import { comIdempotencia, TTL_MS } from "@/lib/api/idempotency";
import { linhaDoEspelho } from "@/lib/channels/linha-do-espelho";
import { CHANNEL_PROVIDER_META } from "@/lib/channels/capabilities";
import { deriveTemplateContract } from "@/lib/channels/meta/template-contract";
import { missingSlots, slotKey } from "@/lib/channels/meta/build-components";
import { renderTemplateBody, renderTemplatePreview } from "@/lib/channels/meta/render-template";
import {
  depsDoRitmo,
  registrarEnvioPorToken,
  segurarEnvioPorToken,
} from "@/lib/messaging/ritmo-do-envio-por-token";
import { createAdminClient } from "@/lib/supabase/admin";
import type { McpContext, McpToolDefinition } from "../types";
import { codigoDaPrevia, pessoaOuRecusa } from "./modelos-meta";

const JANELA_MS = 30 * 60 * 1000;
const ENDPOINT = "mcp:crm_enviar_modelo_meta";
const recusar = (recusa: string, mensagem: string) => ({
  recusa,
  mensagem,
  nenhum_envio_realizado: true as const,
});
const inputShape = {
  conversation_id: z
    .string()
    .uuid()
    .describe("Conversa existente no CRM; confirme a pessoa antes de preparar."),
  nome: z.string().min(1).max(512),
  idioma: z.string().min(2).max(16).default("pt_BR"),
  valores: z.record(z.string(), z.string().max(4096)).default({}),
  chave_de_envio: z
    .string()
    .min(1)
    .max(160)
    .describe(
      "Identificador desta operação. Reutilize a mesma chave em consultas/repetições; nunca troque para contornar resultado incerto.",
    ),
  confirmar: z.boolean().default(false),
  codigo_de_confirmacao: z.string().max(20).optional(),
};
type Entrada = z.infer<z.ZodObject<typeof inputShape>>;
type Recibo = {
  etapa: string;
  status: string;
  conversation_id: string;
  orientacao: string;
  message_id?: string;
  external_id?: string | null;
  sent_at?: string;
  nenhum_envio_realizado?: boolean;
};
type Modelo = {
  name: string;
  language: string;
  category: "UTILITY" | "MARKETING";
  status: string;
  contract_hash: string;
  components: unknown;
  parameter_format: string;
};
type Contato = {
  id: string;
  display_name: string | null;
  phone_number: string | null;
  is_blocked: boolean;
  is_personal: boolean;
  is_anonymized: boolean;
};
type Sessao = {
  id: string;
  provider: string;
  status: string;
  archived_at: string | null;
  phone_number: string | null;
  display_name: string | null;
  meta_phone_number_id: string;
  meta_waba_id: string;
};

/** (C01) Também usada pelo retorno pedido pela equipe (`retorno-da-equipe.ts`): mesma conferência do modelo. */
export async function preparar(
  input: Pick<Entrada, "conversation_id" | "nome" | "idioma" | "valores" | "chave_de_envio">,
  ctx: Pick<McpContext, "supabase" | "organizationId">,
) {
  const { data: conversa, error: erroConversa } = await ctx.supabase
    .from("conversations")
    .select("id, contact_id, channel_session_id, is_group")
    .eq("organization_id", ctx.organizationId)
    .eq("id", input.conversation_id)
    .maybeSingle();
  if (erroConversa || !conversa?.contact_id || !conversa.channel_session_id || conversa.is_group)
    return recusar(
      "conversa_indisponivel",
      "Não consegui conferir esta conversa na empresa. Nada foi enviado.",
    );
  const { data: contato, error: erroContato } = await ctx.supabase
    .from("contacts")
    .select("id, display_name, phone_number, is_blocked, is_personal, is_anonymized")
    .eq("organization_id", ctx.organizationId)
    .eq("id", conversa.contact_id)
    .maybeSingle();
  const c = contato as Contato | null;
  if (erroContato || !c?.phone_number || c.is_blocked || c.is_personal || c.is_anonymized)
    return recusar(
      "contato_indisponivel",
      "Contato indisponível, pessoal ou bloqueado para mensagens. Nada foi enviado.",
    );
  const { data: sessao, error: erroSessao } = await ctx.supabase
    .from("channel_sessions")
    .select(
      "id, provider, status, archived_at, phone_number, display_name, meta_phone_number_id, meta_waba_id",
    )
    .eq("organization_id", ctx.organizationId)
    .eq("id", conversa.channel_session_id)
    .maybeSingle();
  const s = sessao as Sessao | null;
  if (
    erroSessao ||
    !s ||
    s.provider !== CHANNEL_PROVIDER_META ||
    s.status !== "WORKING" ||
    s.archived_at ||
    !s.meta_phone_number_id ||
    !s.meta_waba_id
  )
    return recusar(
      "canal_indisponivel",
      "Esta primeira versão envia apenas pelo WhatsApp oficial conectado desta conversa.",
    );
  const { data: modelo, error: erroModelo } = await linhaDoEspelho<Modelo>(
    ctx.supabase,
    "name, language, category, status, contract_hash, components, parameter_format",
    {
      organizationId: ctx.organizationId,
      channelSessionId: s.id,
      name: input.nome,
      language: input.idioma,
    },
  );
  if (erroModelo || !modelo)
    return recusar(
      "modelo_indisponivel",
      "Não consegui conferir este modelo nesta conexão. Liste ou sincronize os modelos antes de tentar novamente.",
    );
  if (modelo.status !== "APPROVED")
    return recusar(
      "modelo_nao_aprovado",
      "A Meta precisa aprovar o modelo antes do envio. Consulte o estado dele.",
    );
  if (!["UTILITY", "MARKETING"].includes(modelo.category))
    return recusar(
      "categoria_nao_suportada",
      "Esta ferramenta envia modelos de utilidade ou marketing.",
    );
  const contrato = deriveTemplateContract({
    name: modelo.name,
    language: modelo.language,
    parameter_format: modelo.parameter_format,
    components: modelo.components as Parameters<typeof deriveTemplateContract>[0]["components"],
  });
  const parts = modelo.components as Array<{ type?: string; format?: string }>;
  if (
    !Array.isArray(parts) ||
    parts.some(
      (p) => p.type === "CAROUSEL" || (p.type === "HEADER" && p.format && p.format !== "TEXT"),
    ) ||
    contrato.slots.some((p) => p.expects !== "text")
  )
    return recusar(
      "somente_texto",
      "Esta primeira versão envia modelos de texto. Mídia, carrossel e botões com valores variáveis ficam fora desta ferramenta.",
    );
  const chaves = new Set(contrato.slots.map((p) => slotKey(p.address, p.key)));
  if (
    missingSlots(contrato, input.valores).length ||
    Object.keys(input.valores).some((k) => !chaves.has(k))
  )
    return recusar(
      "valores_invalidos",
      "Preencha exatamente as variáveis indicadas na lista do modelo, sem campos extras.",
    );
  const meta = {
    name: modelo.name,
    language: modelo.language,
    parameterFormat: modelo.parameter_format,
  };
  const mensagem = renderTemplatePreview(modelo.components, input.valores, meta);
  const body = renderTemplateBody(modelo.components, input.valores, meta);
  if (!body.trim() || body.length > 4096)
    return recusar(
      "valores_invalidos",
      "O texto preenchido precisa ter entre 1 e 4096 caracteres.",
    );
  const valores = Object.fromEntries(
    Object.entries(input.valores).sort(([a], [b]) => a.localeCompare(b)),
  );
  const snapshot = {
    conversation_id: input.conversation_id,
    contact_id: c.id,
    destinatario: c.phone_number,
    channel_session_id: s.id,
    numero: s.meta_phone_number_id,
    telefone_de_saida: s.phone_number,
    conta: s.meta_waba_id,
    nome: modelo.name,
    idioma: modelo.language,
    categoria: modelo.category,
    contrato: modelo.contract_hash,
    componentes: modelo.components,
    formato: modelo.parameter_format,
    valores,
    chave_de_envio: input.chave_de_envio,
  };
  return { snapshot, mensagem, body, modelo, contato: c, sessao: s };
}

export const crmEnviarModeloMeta: McpToolDefinition<typeof inputShape> = {
  name: "crm_enviar_modelo_meta",
  description:
    "Envia UM modelo de texto aprovado da Meta (UTILITY ou MARKETING) para uma conversa existente, pelo CRM. " +
    "Primeiro use confirmar:false e mostre destinatário, número de saída, mensagem inteira, categoria e possível cobrança da Meta. " +
    "Somente com o OK específico da pessoa para este envio, repita os mesmos dados, chave_de_envio e código com confirmar:true. " +
    "A aprovação de criar um modelo não autoriza enviá-lo. Não envia listas nem muda o comportamento da Marina. " +
    "Se o resultado for incerto, NÃO tente outra chave: confira a conversa. Recibo sent não significa delivered.",
  inputSchema: inputShape,
  category: "write",
  requiresRole: "agent",
  requiresScope: "meta_templates:send",
  redigirParaAuditoria: (args) => ({
    conversation_id: args.conversation_id,
    nome: args.nome,
    idioma: args.idioma,
    confirmar: args.confirmar,
  }),
  handler: async (input, ctx) => {
    if (ctx.actor.type === "ai_agent" || ctx.role === "ai_operator")
      return recusar(
        "so_pessoa",
        "O envio de modelos desta ferramenta é operado pela equipe, não pelo agente de atendimento.",
      );
    const { data: chave, error } = await ctx.supabase
      .from("api_tokens")
      .select("scopes")
      .eq("organization_id", ctx.organizationId)
      .eq("id", ctx.apiTokenId)
      .is("revoked_at", null)
      .maybeSingle();
    if (
      error ||
      !Array.isArray(chave?.scopes) ||
      !chave.scopes.includes("messages:write") ||
      !chave.scopes.includes("meta_templates:send")
    )
      return recusar(
        "sem_permissao_envio",
        "Esta chave não tem permissão de envio. A permissão de criar modelos, sozinha, não permite enviar mensagens.",
      );
    const quem = await pessoaOuRecusa(ctx, "meta_templates:send");
    if ("recusa" in quem) return quem;
    const p = await preparar(input, ctx);
    if ("recusa" in p) return p;
    const base = {
      organizationId: ctx.organizationId,
      apiTokenId: ctx.apiTokenId,
      wabaId: p.sessao.meta_waba_id,
    };
    const rascunho = {
      nome: p.modelo.name,
      idioma: p.modelo.language,
      categoria: p.modelo.category,
    };
    const janela = Math.floor(Date.now() / JANELA_MS);
    const codigo = (j: number) =>
      codigoDaPrevia(base, rascunho, [p.snapshot], j, "c01:modelo-meta:envio:v1");
    if (!input.confirmar)
      return {
        etapa: "previa",
        nenhum_envio_realizado: true,
        pessoa: quem.nome,
        destinatario: { nome: p.contato.display_name, telefone: p.contato.phone_number },
        conversation_id: input.conversation_id,
        canal_de_saida: {
          nome: p.sessao.display_name,
          telefone: p.sessao.phone_number,
          id: p.sessao.id,
        },
        nome: p.modelo.name,
        idioma: p.modelo.language,
        categoria: p.modelo.category,
        mensagem: p.mensagem,
        cobranca:
          "A Meta pode cobrar por este envio conforme a categoria e a conta. Esta prévia não informa um preço confirmado.",
        codigo_de_confirmacao: codigo(janela),
        valido_ate: new Date((janela + 2) * JANELA_MS).toISOString(),
        proximo_passo:
          "Mostre a prévia inteira. Só depois do OK específico, confirme com os mesmos dados e a mesma chave de envio.",
      };
    const recebido = input.codigo_de_confirmacao?.toUpperCase() ?? "";
    if (
      !/^[A-F0-9]{16}$/.test(recebido) ||
      ![janela, janela - 1].some((j) =>
        timingSafeEqual(Buffer.from(recebido), Buffer.from(codigo(j))),
      )
    )
      return recusar(
        "previa_invalida",
        "A prévia venceu ou os dados mudaram. Prepare novamente e peça a confirmação deste envio.",
      );
    const resultado = await comIdempotencia<Recibo>({
      db: ctx.supabase,
      organizationId: ctx.organizationId,
      endpoint: ENDPOINT,
      chave: `${ctx.apiTokenId}:${input.chave_de_envio}`,
      corpo: p.snapshot,
      reservaMs: TTL_MS,
      exigirReserva: true,
      executar: async () => {
        let antesDoEnvio = true;
        let previaRecusada = false;
        try {
          const ritmo = await depsDoRitmo(createAdminClient());
          const segurado = await segurarEnvioPorToken(ritmo, {
            organizationId: ctx.organizationId,
            conversationId: input.conversation_id,
            requestId: ctx.requestId,
          });
          antesDoEnvio = false;
          const message = await sendMessageHandler(
            ctx.supabase,
            {
              organization_id: ctx.organizationId,
              actor: ctx.actor,
              requestId: ctx.requestId,
              immediateOnly: true,
              beforeExternalSend: async () => {
                const atual = await preparar(input, ctx);
                if (
                  "recusa" in atual ||
                  JSON.stringify(atual.snapshot) !== JSON.stringify(p.snapshot)
                ) {
                  previaRecusada = true;
                  throw new Error(
                    "A conversa ou o modelo mudou depois da confirmação; envio interrompido.",
                  );
                }
              },
            },
            {
              conversation_id: input.conversation_id,
              type: "template",
              body: p.body,
              template_name: input.nome,
              template_language: input.idioma,
              template_values: input.valores,
            },
          );
          await registrarEnvioPorToken(ritmo, ctx.organizationId, segurado, message.status);
          return {
            resposta: {
              etapa: "recibo",
              message_id: message.id,
              status: message.status,
              external_id: message.external_id,
              sent_at: message.sent_at,
              conversation_id: input.conversation_id,
              orientacao:
                "Confira o estado na conversa; aceitação do envio não comprova entrega ou leitura.",
            },
            status: 200,
          };
        } catch {
          // Não expor mensagem do provedor/credenciais; não liberar a operação em erro ambíguo.
          return {
            resposta: {
              etapa: "recibo",
              status: antesDoEnvio || previaRecusada ? "recusado" : "incerto",
              ...(antesDoEnvio || previaRecusada ? { nenhum_envio_realizado: true } : {}),
              conversation_id: input.conversation_id,
              orientacao:
                antesDoEnvio || previaRecusada
                  ? "Nenhuma mensagem foi enviada: a conferência anterior ao envio recusou a operação. Prepare uma nova prévia depois de resolver a causa."
                  : "Não repita com outra chave. Confira a conversa e o recibo antes de qualquer nova tentativa.",
            },
            status: 202,
          };
        }
      },
    });
    if (resultado.tipo === "conflito")
      return recusar(
        "chave_reutilizada",
        "Esta chave de envio já representa outro conteúdo. Confira a operação anterior.",
      );
    if (resultado.tipo === "em_curso")
      return {
        recusa: "envio_em_curso",
        mensagem:
          "Esta operação está em curso ou sem recibo confirmado. Não troque a chave; confira a conversa.",
      };
    return { ...resultado.resposta, deduplicado: resultado.tipo === "replay" };
  },
};
