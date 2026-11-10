/**
 * (C01) Modelos da Meta (WhatsApp oficial) — operados pelas ATENDENTES, pelo Claude delas, com chave
 * pessoal. `apenasHumano`: o agente de atendimento não recebe estas capacidades; o handler também recusa.
 * O texto que vai ao modelo é a `description` de `lib/mcp/tools/modelos-meta.ts`.
 */
import { declararTools } from "./tipos";

export const TOOLS_MODELOS_META = declararTools([
  {
    name: "crm_enviar_modelo_meta", category: "write",
    rotulo: "Enviar um modelo aprovado com prévia e confirmação",
    explicacao: "Mostra a mensagem inteira e o destinatário. Depois da confirmação específica, envia pelo CRM um modelo de texto aprovado pela Meta e devolve o recibo da conversa.",
    oQueToca: "Conversa e envio pelo WhatsApp oficial", risco: "atencao", pacotes: ["organizar"], apenasHumano: true,
  },
  {
    name: "crm_listar_modelos_meta",
    category: "read",
    rotulo: "Ver os modelos de mensagem aprovados pela Meta",
    explicacao:
      "Mostra os modelos de mensagem do WhatsApp oficial da empresa, com o texto, as partes que mudam e se a " +
      "Meta aprovou, recusou ou ainda está analisando. Só lê; não manda nada.",
    oQueToca: "Modelos do WhatsApp oficial",
    risco: "seguro",
    pacotes: ["organizar"],
    apenasHumano: true,
  },
  {
    name: "crm_criar_modelo_meta",
    category: "write",
    rotulo: "Criar modelo de mensagem e enviar para a aprovação da Meta",
    explicacao:
      "Monta um modelo de texto do WhatsApp oficial, mostra a prévia e, com o sim de quem está usando, envia " +
      "para a Meta aprovar. Não manda mensagem a nenhum cliente; o modelo fica na conta da empresa na Meta.",
    oQueToca: "Modelos do WhatsApp oficial",
    risco: "atencao",
    pacotes: ["organizar"],
    apenasHumano: true,
  },
]);
