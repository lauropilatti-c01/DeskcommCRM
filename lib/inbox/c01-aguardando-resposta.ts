/**
 * C01 — "Aguardando nossa resposta" e a etiqueta de aluno no cartão da lista.
 *
 * Pedido da equipe comercial (23/11/2026, documento de 21/11, aba Melhorias,
 * itens 3 e 4; aba Erros, item 1):
 *
 *  - o cartão da conversa em que o cliente escreveu e ninguém respondeu fica
 *    destacado, e o destaque só sai quando alguém RESPONDE ao cliente. O negrito
 *    de `unread_count_for_assignee` não serve: ele zera quando alguém abre a
 *    conversa, e abrir não é responder;
 *  - a etiqueta `aluno` aparece no cartão mesmo quando foi posta na CONVERSA. O
 *    cartão mostrava só as etiquetas do contato, e só as duas primeiras.
 *
 * A régua é a das colunas que o banco já mantém (`fn_mark_conversation_message`
 * e o envio pelo CRM em `app/api/v1/messages/_handler.ts`): `last_inbound_at` é
 * a última mensagem do cliente, `last_outbound_at` a última que saiu para ele.
 * Nota interna não grava `last_outbound_at`, então não apaga o destaque.
 *
 * shortcut: qualquer saída para o cliente apaga o destaque, mesmo sem uma pessoa
 * ter respondido: envio que falhou (no pré-voo ou depois, pelo status do canal),
 * mensagem na fila com o canal fora, disparo de campanha e acompanhamento
 * automático. É a mesma régua de `awaiting_since`. Se a equipe precisar, ler o
 * status e a origem da última saída na consulta da lista.
 */

/** Etiquetas que vêm primeiro no cartão, antes das outras. */
export const ETIQUETAS_PRIMEIRO = ["aluno"] as const;

/**
 * O cliente escreveu depois da última mensagem que saiu para ele, e a conversa
 * não está com o automático nem encerrada.
 *
 * Conversa com o automático fica de fora: a IA responde em segundos e o cartão
 * piscaria. `encerrada` fica de fora porque fechar não é esperar resposta, e
 * `contatoFora` (bloqueado, pediu para sair, ou anonimizado) porque não se
 * responde a ele: o destaque nunca sairia e convidaria a desbloquear.
 */
export function aguardaNossaResposta(c: {
  last_inbound_at?: string | null;
  last_outbound_at?: string | null;
  comAutomatico: boolean;
  encerrada: boolean;
  contatoFora: boolean;
}): boolean {
  if (c.comAutomatico || c.encerrada || c.contatoFora || !c.last_inbound_at) return false;
  if (!c.last_outbound_at) return true;
  return Date.parse(c.last_inbound_at) > Date.parse(c.last_outbound_at);
}

/**
 * As etiquetas do cartão: as do contato e as da conversa, sem repetir, com as de
 * `ETIQUETAS_PRIMEIRO` na frente. A ordem das demais é a de sempre (contato
 * primeiro), para o cartão de quem não tem `aluno` não mudar.
 */
export function etiquetasDoCartao(
  doContato: readonly string[] | null | undefined,
  daConversa: readonly string[] | null | undefined,
): string[] {
  const todas = [...new Set([...(doContato ?? []), ...(daConversa ?? [])])];
  const primeiro: string[] = ETIQUETAS_PRIMEIRO.filter((e) => todas.includes(e));
  return [...primeiro, ...todas.filter((e) => !primeiro.includes(e))];
}
