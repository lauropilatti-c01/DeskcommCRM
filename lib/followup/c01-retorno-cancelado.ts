/** Veto definitivo de UMA promessa C01, não opt-out genérico do contato.
 * O worker já reconhece terminal e cancela somente o job com o lease atual.
 * Falhas de leitura, configuração, relógio e prova incompleta não usam esta classe.
 */
export class RetornoC01CanceladoError extends Error {
  readonly terminal = true;

  constructor(
    reason:
      "consent_changed" | "restricted" | "human" | "new_reply" | "purchased" | "offer_changed",
  ) {
    super(`c01_callback_${reason}`);
    this.name = "RetornoC01CanceladoError";
  }
}

/**
 * (C01, -c01.34) O retorno pedido pela equipe barrado no corte final, sob a trava do contato
 * (`assertAcompanhamentoC01Supabase`). `nao_enviar` é terminal; `adiar` não é. Quem trata é
 * `runRetornoDaEquipe` (followup-turn), que registra o desfecho no retorno.
 */
export class RetornoDaEquipeBarradoError extends Error {
  readonly terminal: boolean;

  constructor(
    readonly motivo: string,
    readonly ate: Date | null = null,
  ) {
    super(`c01_retorno_equipe_${motivo}`);
    this.name = "RetornoDaEquipeBarradoError";
    this.terminal = ate === null;
  }
}
