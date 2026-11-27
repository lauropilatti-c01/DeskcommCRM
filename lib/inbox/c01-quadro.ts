/**
 * C01 — o quadro da Inbox: em que coluna cada conversa aparece.
 *
 * Pedido da equipe comercial (23/11/2026, história CRM-AC23-06): ver a situação
 * de cada conversa em colunas e responder na própria Inbox. A unidade é a
 * CONVERSA (a mesma da lista), não o negócio do quadro de vendas.
 *
 * A ordem das regras decide o que acontece quando há mais de um sinal:
 *
 *   1. Alerta: o cliente espera nossa resposta, ou a IA pediu ajuda.
 *   2. Fora do quadro: negócio Ganho ou Perdido.
 *   3. Agendado: retorno marcado para OUTRO dia civil de Brasília. Mais tarde no
 *      mesmo dia não muda a coluna: o cartão mostra o horário (resposta da Pri).
 *   4. Aguardando Pagamento: só com marca explícita (etiqueta ou acompanhamento
 *      de pagamento). Ter enviado o link não comprova nada.
 *   5. Follow-up: acompanhamento ativo.
 *   6. A etapa do negócio no funil Vendas Petrobras.
 *   7. Sem etapa: o resto, no fim, para nenhuma conversa carregada sumir.
 *
 * Só funções puras: quem lê o banco é `c01-quadro-sinais.ts`.
 */
import { FUSO_C01, dataEmBrasilia } from "@/lib/comercial-operacoes/regras";
import { comandoDaConversa, STATUS_ENCERRADOS } from "@/lib/inbox/comando-da-conversa";
import type { Conversation } from "@/lib/types/messaging";

import { aguardaNossaResposta, etiquetasDoCartao } from "./c01-aguardando-resposta";

export const COLUNAS_DO_QUADRO = [
  "alerta",
  "abordagem",
  "apresentacao",
  "negociacao",
  "aguardando_pagamento",
  "follow_up",
  "agendado",
  "sem_etapa",
] as const;
export type ColunaDoQuadro = (typeof COLUNAS_DO_QUADRO)[number];

export const ROTULO_DA_COLUNA = {
  alerta: "Alerta",
  abordagem: "Abordagem",
  apresentacao: "Apresentação",
  negociacao: "Negociação",
  aguardando_pagamento: "Aguardando Pagamento",
  follow_up: "Follow-up",
  agendado: "Agendado",
  sem_etapa: "Sem etapa",
} as const satisfies Record<ColunaDoQuadro, string>;

/** Os funis lidos. O do laboratório tem outro nome. */
export const FUNIS_DO_QUADRO = ["Vendas Petrobras", "Vendas Petrobras (laboratório)"] as const;

/** Etapa do funil → coluna. Ganho e Perdido saem pelo status do negócio, não pelo nome. */
export const COLUNA_DA_ETAPA: Readonly<Record<string, ColunaDoQuadro>> = {
  Novo: "abordagem",
  "Primeiro contato": "abordagem",
  "Em qualificação": "apresentacao",
  Qualificado: "apresentacao",
  "Em negociação": "negociacao",
};

export const ETIQUETA_AGUARDANDO_PAGAMENTO = "aguardando-pagamento";

/** O que a lista traz para o quadro (montado no servidor, `c01-quadro-sinais.ts`). */
export interface SinaisDoNegocio {
  /** Nome da etapa do negócio no funil do quadro; null sem negócio ou com dois empatados. */
  etapa: string | null;
  /** Negócio ganho ou perdido. */
  fechado: boolean;
  etiquetas_do_negocio: string[];
  /** Retornos vivos e o `retorno_combinado` do negócio: ISO ou `AAAA-MM-DD`. */
  retornos: string[];
  acompanhamento: boolean;
  /** (C01, -c01.39) Inscrição viva de um fluxo com `settings.c01_acompanhamento.kind = "pagamento"`. */
  acompanhamento_de_pagamento: boolean;
}

export interface SinaisDoCartao extends SinaisDoNegocio {
  aguarda: boolean;
  pedidos: number;
  /** Do contato e da conversa. */
  etiquetas: readonly string[];
}

export interface RetornoDoCartao {
  /** `AAAA-MM-DD` em Brasília. */
  dia: string;
  /** `HH:mm` em Brasília; null quando só há o dia. */
  hora: string | null;
  hoje: boolean;
}

const SO_DIA = /^\d{4}-\d{2}-\d{2}$/;
// `HH:mm` como dado (não texto de tela): locale neutro, como `dataEmBrasilia`.
const HORA_EM_BRASILIA = new Intl.DateTimeFormat("en-CA", {
  timeZone: FUSO_C01,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** O retorno mais próximo de hoje em diante (Brasília). Valor que não é data fica de fora. */
export function proximoRetorno(retornos: readonly string[], agora: Date): RetornoDoCartao | null {
  const hoje = dataEmBrasilia(agora);
  let melhor: { chave: string; r: RetornoDoCartao } | null = null;
  for (const valor of retornos) {
    let r: RetornoDoCartao;
    let chave: string;
    if (SO_DIA.test(valor)) {
      // Só o dia vem antes de qualquer hora do mesmo dia: o combinado é "nesse dia".
      r = { dia: valor, hora: null, hoje: valor === hoje };
      chave = `${valor} `;
    } else {
      const ms = Date.parse(valor);
      if (Number.isNaN(ms)) continue;
      const instante = new Date(ms);
      r = { dia: dataEmBrasilia(instante), hora: HORA_EM_BRASILIA.format(instante), hoje: false };
      r.hoje = r.dia === hoje;
      chave = `${r.dia} ${r.hora}`;
    }
    if (r.dia < hoje) continue;
    if (!melhor || chave < melhor.chave) melhor = { chave, r };
  }
  return melhor?.r ?? null;
}

/** A coluna da conversa; `null` = fora do quadro (negócio ganho ou perdido). */
export function colunaDoQuadro(s: SinaisDoCartao, agora: Date): ColunaDoQuadro | null {
  if (s.aguarda || s.pedidos > 0) return "alerta";
  if (s.fechado) return null;
  const retorno = proximoRetorno(s.retornos, agora);
  if (retorno && !retorno.hoje) return "agendado";
  const etiquetas = [...s.etiquetas, ...s.etiquetas_do_negocio];
  if (s.acompanhamento_de_pagamento || etiquetas.includes(ETIQUETA_AGUARDANDO_PAGAMENTO)) {
    return "aguardando_pagamento";
  }
  if (s.acompanhamento) return "follow_up";
  return (s.etapa && COLUNA_DA_ETAPA[s.etapa]) || "sem_etapa";
}

type ConversaDaLista = Conversation & {
  contacts?: {
    tags?: string[] | null;
    is_blocked?: boolean | null;
    is_anonymized?: boolean | null;
    force_human?: boolean | null;
  } | null;
};

const SEM_NEGOCIO: SinaisDoNegocio = {
  etapa: null,
  fechado: false,
  etiquetas_do_negocio: [],
  retornos: [],
  acompanhamento: false,
  acompanhamento_de_pagamento: false,
};

/** Os sinais de uma conversa da lista. O "aguarda" é a MESMA regra do cartão da lista (`ConversationListItem`). */
export function sinaisDaConversa(conv: ConversaDaLista, automaticoDaOrg?: boolean): SinaisDoCartao {
  const c = conv.contacts ?? null;
  const { comando } = comandoDaConversa({
    status: conv.status,
    assigned_to_user_id: conv.assigned_to_user_id,
    assigned_to_user_name: conv.assigned_to_user_name ?? null,
    assignee_kind: conv.assignee_kind ?? null,
    bot_silenced_until: conv.bot_silenced_until ?? null,
    last_handoff_reason: conv.last_handoff_reason ?? null,
    force_human: c?.force_human ?? null,
    is_blocked: c?.is_blocked ?? null,
    is_group: conv.is_group ?? false,
    automaticoDaOrg,
  });
  return {
    ...SEM_NEGOCIO,
    ...conv.c01_quadro,
    aguarda: aguardaNossaResposta({
      last_inbound_at: conv.last_inbound_at,
      ultimaRespostaHumana: conv.respostas?.[0]?.sent_at,
      comAutomatico: comando.quem === "automatico",
      encerrada: STATUS_ENCERRADOS.has(conv.status),
      contatoFora: Boolean(c?.is_blocked) || Boolean(c?.is_anonymized),
    }),
    pedidos: conv.pedidos?.length ?? 0,
    etiquetas: etiquetasDoCartao(c?.tags, conv.tags),
  };
}

export interface CartaoDoQuadro<T> {
  conversa: T;
  etapa: string | null;
  retorno: RetornoDoCartao | null;
}

export interface Quadro<T> {
  colunas: Record<ColunaDoQuadro, CartaoDoQuadro<T>[]>;
  /** Conversas distintas carregadas (as do quadro mais as de fora). */
  total: number;
  fora: number;
}

/** Monta o quadro com as conversas já carregadas pela lista. Uma conversa repetida entre páginas conta uma vez. */
export function montarQuadro<T extends ConversaDaLista>(
  conversas: readonly T[],
  agora: Date,
  automaticoDaOrg?: boolean,
): Quadro<T> {
  const colunas = Object.fromEntries(COLUNAS_DO_QUADRO.map((c) => [c, []])) as unknown as Quadro<T>["colunas"];
  const vistas = new Set<string>();
  let fora = 0;
  for (const conversa of conversas) {
    if (vistas.has(conversa.id)) continue;
    vistas.add(conversa.id);
    const s = sinaisDaConversa(conversa, automaticoDaOrg);
    const coluna = colunaDoQuadro(s, agora);
    if (coluna === null) fora++;
    else colunas[coluna].push({ conversa, etapa: s.etapa, retorno: proximoRetorno(s.retornos, agora) });
  }
  return { colunas, total: vistas.size, fora };
}
