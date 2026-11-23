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
 * A lista fornece a última resposta humana aceita pelo canal separada da última
 * atividade. Uma tentativa, um envio automático ou uma nota não encerram a espera.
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
  ultimaRespostaHumana?: string | null;
  comAutomatico: boolean;
  encerrada: boolean;
  contatoFora: boolean;
}): boolean {
  if (c.comAutomatico || c.encerrada || c.contatoFora || !c.last_inbound_at) return false;
  if (!c.ultimaRespostaHumana) return true;
  // Empate é inconclusivo (alguns canais só dão o segundo).
  return !(Date.parse(c.ultimaRespostaHumana) > Date.parse(c.last_inbound_at));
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
