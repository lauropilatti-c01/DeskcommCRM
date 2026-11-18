/**
 * (C01) Retorno pedido pela EQUIPE, pelo Claude da pessoa, com chave pessoal e a concessão `followups:person`.
 * `apenasHumano`: o agente de atendimento não recebe estas capacidades; o handler também recusa.
 */
import { declararTools } from "./tipos";

export const TOOLS_RETORNO_DA_EQUIPE = declararTools([
  {
    name: "crm_agendar_retorno_da_equipe", category: "write",
    rotulo: "Pedir que a Marina retome uma conversa num dia e horário",
    explicacao: "Mostra o contato, a data e hora de Brasília e o que a Marina vai fazer. Depois da confirmação, marca um retorno para aquela conversa; se o cliente aceitar com clareza, a conversa passa para a pessoa escolhida.",
    oQueToca: "Retorno agendado da conversa", risco: "atencao", pacotes: ["organizar"], apenasHumano: true,
  },
  {
    name: "crm_cancelar_retorno_da_equipe", category: "write",
    rotulo: "Cancelar o retorno pedido pela equipe",
    explicacao: "Desmarca o retorno que a equipe pediu para a conversa, sem enviar nada, e desfaz a passagem combinada.",
    oQueToca: "Retorno agendado da conversa", risco: "atencao", pacotes: ["organizar"], apenasHumano: true,
  },
]);
