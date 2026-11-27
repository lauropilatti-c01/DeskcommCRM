/**
 * (C01, c01.38) Controle e Pagamento: acompanhamentos que a VENDEDORA liga dentro da conversa.
 *
 * Regras puras (sem banco). Quem lê o banco é `c01-controle-pagamento-runtime.ts`.
 *
 * - Controle: 1º toque 40 min depois de ligar (ou da última resposta da equipe, o que vier depois);
 *   2º toque no dia seguinte, a partir das 10h de Brasília. Resposta do cliente cancela os toques
 *   pendentes (`cancel_on_reply` do fluxo). Com o Controle ainda ligado, a próxima resposta da
 *   vendedora DEPOIS de uma mensagem do cliente rearma um ciclo novo (`deveRearmarControle`).
 * - Pagamento: liga quando a vendedora manda o link; esperas em `PARAMETROS_C01_CP.pagamento`.
 *   Antes de CADA envio, a compra é conferida: comprou, em revisão ou sem dado confiável não envia.
 * - Os dois: só com a conversa assumida pela pessoa que ligou; nunca enquanto a equipe deve
 *   resposta; fora das 24 h só modelo aprovado; 8h às 21h de Brasília; nunca cobram nem geram cobrança.
 *
 * O fluxo (textos e modelos) é configuração: o grafo publicado declara
 * `settings.c01_acompanhamento.kind = "controle" | "pagamento"`. Nada aqui cria ou liga fluxo.
 */
import { z } from "zod";

import type { DecisaoAcompanhamento } from "./c01-acompanhamento";

export const TIPOS_C01_CP = ["controle", "pagamento"] as const;
export type TipoC01CP = (typeof TIPOS_C01_CP)[number];
export const ehTipoC01CP = (v: unknown): v is TipoC01CP => v === "controle" || v === "pagamento";

/**
 * TODOS os tempos num só lugar. Valores candidatos do pedido da Pri (23/11); esperas e quantidade de
 * toques do Pagamento ainda dependem do OK do Lauro. Nada fala com lead antes do OK aos textos.
 */
export const PARAMETROS_C01_CP = {
  controle: { primeiraEsperaMin: 40, segundoToqueHoraBrasilia: 10, toques: 2 },
  /**
   * Toque n sai `esperasMin[n-1]` depois do anterior (o 1º, depois de ligar). Sequência da Pri (23/11):
   * 20 min, 2 h, 30 min, 2 h. O fluxo publicado tem de 1 a 4 mensagens; com menos, termina no nó final
   * (c01.39: os toques 3 e 4 só existem quando o fluxo ganhar as mensagens, com o OK do Lauro aos textos).
   */
  pagamento: { esperasMin: [20, 120, 30, 120] as readonly number[] },
  /** Faixa de envio em Brasília: 8h inclusive, 21h exclusive. */
  faixa: { inicio: 8, fim: 21 },
  /** Folga para o texto livre caber dentro das 24 h da última mensagem do cliente. */
  janelaMargemMin: 5,
  /** Compra sem resposta (coleta em curso): reconsulta a cada 5 min, até 60 min depois do horário. */
  compra: { reconsultaMin: 5, limiteMin: 60 },
} as const;

export const CHAVE_DA_MARCA: Record<TipoC01CP, string> = {
  controle: "c01_controle",
  pagamento: "c01_pagamento",
};

/** A marca em `conversations.metadata[CHAVE_DA_MARCA[tipo]]`: quem ligou, quando e o ciclo vivo. */
export const marcaC01CPSchema = z
  .object({
    ligado_por_user_id: z.string().uuid(),
    ligado_em: z.string().datetime({ offset: true }),
    pointer_id: z.string().uuid(),
    /** A inscrição do ciclo atual. null: Controle ligado esperando a resposta da equipe. */
    enrollment_id: z.string().uuid().nullable(),
    /** Quando o ciclo atual começou. Ciclo novo só com mensagem do cliente depois deste instante. */
    ciclo_em: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();
export type MarcaC01CP = z.infer<typeof marcaC01CPSchema>;

export function lerMarcaC01CP(raw: unknown): MarcaC01CP | null {
  const r = marcaC01CPSchema.safeParse(raw);
  return r.success ? r.data : null;
}

export interface ContatoC01CP {
  is_blocked: boolean | null;
  ai_opt_out: boolean | null;
  force_human: boolean | null;
  is_anonymized: boolean | null;
  is_personal: boolean | null;
  is_merged_into: string | null;
  /** (C01, -c01.39) Etiqueta "não chamar" no contato ou num negócio dele. */
  nao_contatar?: boolean | null;
}

/** Restrição do contato que nenhuma liberação desfaz. `force_human` (trava de passagem) inclusive. */
export function restricaoDoContatoC01CP(c: ContatoC01CP): string | null {
  if (c.is_blocked) return "contato_bloqueado";
  if (c.ai_opt_out) return "sempre_atendimento_humano";
  if (c.force_human) return "trava_de_passagem";
  if (c.is_anonymized || c.is_merged_into || c.is_personal) return "contato_restrito";
  if (c.nao_contatar) return "nao_contatar";
  return null;
}

export interface DonaC01CP {
  assignee_kind: string | null;
  assigned_to_user_id: string | null;
}

/** A conversa está com a pessoa que ligou este acompanhamento, e a marca aponta para ESTA inscrição. */
export function donaDaInscricaoC01CP(
  marca: MarcaC01CP | null,
  enrollmentId: string,
  conversa: DonaC01CP,
): "ok" | "desligado" | "conversa_com_outra_pessoa" {
  if (!marca || marca.enrollment_id !== enrollmentId) return "desligado";
  if (conversa.assignee_kind !== "user" || conversa.assigned_to_user_id !== marca.ligado_por_user_id)
    return "conversa_com_outra_pessoa";
  return "ok";
}

/**
 * Liberação estreita das travas de "pessoa no comando" (silêncio da IA e conversa de humano) para
 * o envio de Controle/Pagamento. Só vale para a inscrição criada pela dona atual da conversa,
 * só nestes dois fluxos, e nunca com contato restrito ou trava de passagem (`force_human`).
 */
export function donaLiberaC01CP(
  row: { tipo: unknown; marca: unknown } & DonaC01CP & ContatoC01CP,
  enrollmentId: string,
): boolean {
  if (!ehTipoC01CP(row.tipo)) return false;
  if (restricaoDoContatoC01CP(row) !== null) return false;
  return donaDaInscricaoC01CP(lerMarcaC01CP(row.marca), enrollmentId, row) === "ok";
}

const H = 3_600_000;
const MIN = 60_000;
const BRT = 3 * H;

/** O instante permitido mais próximo a partir de `at`, na faixa de Brasília. */
export function proximoHorarioPermitidoC01CP(at: number): number {
  const local = new Date(at - BRT);
  const hora = local.getUTCHours();
  const { inicio, fim } = PARAMETROS_C01_CP.faixa;
  if (hora >= inicio && hora < fim) return at;
  if (hora >= fim) local.setUTCDate(local.getUTCDate() + 1);
  local.setUTCHours(inicio, 0, 0, 0);
  return +local + BRT;
}

/** `hora`h de Brasília do dia seguinte ao dia (em Brasília) de `at`. */
export function diaSeguinteAsC01CP(at: number, hora: number): number {
  const local = new Date(at - BRT);
  local.setUTCDate(local.getUTCDate() + 1);
  local.setUTCHours(hora, 0, 0, 0);
  return +local + BRT;
}

export interface ToqueC01CP {
  enviadoEm: string | null;
  confirmado: boolean;
  falhou: boolean;
}

export type CompraC01CP =
  | { status: "confirmado" | "revisao" | "indisponivel" | "nao_comprou_confirmado"; complete: boolean }
  | "ganho"
  | "sem_negocio";

export interface FatosC01CP {
  tipo: TipoC01CP;
  enrollmentId: string;
  marca: MarcaC01CP | null;
  conversa: DonaC01CP & { status: string | null };
  contato: ContatoC01CP;
  /** `followup_enrollments.started_at`: o início do ciclo. */
  inicio: string;
  ultimaDoCliente: string | null;
  /** Última mensagem de PESSOA da equipe (`sent_via = 'user'`) com recibo do canal. */
  ultimaDaEquipe: string | null;
  /** Modo do passo atual do fluxo (`fim`: o nó final). */
  passo: "text" | "template" | "fim" | "outro";
  /** Toques já tentados por esta inscrição, em ordem, fora o passo atual. */
  toques: ToqueC01CP[];
  /** Posição do passo atual entre as mensagens do fluxo (1 = primeira); null fora de um caminho linear. */
  posicao: number | null;
}

/**
 * O número do toque vem do grafo, não da contagem de tentativas: um toque pulado sem registro
 * (veto antes do envio) faria o 2º passo valer como 1º e sair 40 min depois, em vez do dia seguinte.
 */
export function posicaoDoToqueC01CP(nodesRaw: unknown, edgesRaw: unknown, nodeId: unknown): number | null {
  const nodes = (Array.isArray(nodesRaw) ? nodesRaw : []) as Array<{ id?: unknown; type?: unknown }>;
  const edges = (Array.isArray(edgesRaw) ? edgesRaw : []) as Array<{ source?: unknown; target?: unknown }>;
  const tipo = new Map(nodes.map((n) => [n.id, n.type]));
  const vistos = new Set<unknown>();
  let atual = nodes.find((n) => n.type === "trigger")?.id;
  let posicao = 0;
  while (atual !== undefined && !vistos.has(atual)) {
    vistos.add(atual);
    if (tipo.get(atual) === "action") {
      posicao++;
      if (atual === nodeId) return posicao;
    }
    const saidas = edges.filter((e) => e.source === atual);
    if (saidas.length !== 1) return null; // só caminho linear: bifurcação não tem posição confiável
    atual = saidas[0]!.target;
  }
  return null;
}

export type EtapaC01CP =
  | DecisaoAcompanhamento
  | { kind: "conferir_compra"; vence: number; touch: number; transport: "text" | "template" };

/** Passo atual já sem "fim"/"outro" (tratados no começo de `avaliarC01CP`). */
type PassoDeEnvio = "text" | "template";

const ms = (v: string | null) => (v === null ? NaN : Date.parse(v));
const adiar = (at: number, reason: string): DecisaoAcompanhamento => ({
  kind: "defer",
  reason,
  until: new Date(at).toISOString(),
});
const cancelar = (reason: string): DecisaoAcompanhamento => ({ kind: "cancel", reason });

/** Quando o toque `n` vence, ou null quando a sequência acabou. */
function vencimento(f: FatosC01CP, n: number): number | null {
  const base1 = Math.max(ms(f.inicio), Number.isFinite(ms(f.ultimaDaEquipe)) ? ms(f.ultimaDaEquipe) : -Infinity);
  if (f.tipo === "controle") {
    const p = PARAMETROS_C01_CP.controle;
    if (n > p.toques) return null;
    if (n === 1) return base1 + p.primeiraEsperaMin * MIN;
    return diaSeguinteAsC01CP(ms(f.toques[n - 2]!.enviadoEm), p.segundoToqueHoraBrasilia);
  }
  const esperas = PARAMETROS_C01_CP.pagamento.esperasMin;
  if (n > esperas.length) return null;
  const base = n === 1 ? base1 : ms(f.toques[n - 2]!.enviadoEm);
  return base + esperas[n - 1]! * MIN;
}

/**
 * Tudo o que se decide sem consultar compras. Mesmo contrato na escolha (motor) e no corte do envio.
 * Horário antes da dona: nada sai antes do vencimento, e a marca é gravada logo depois da inscrição.
 */
export function avaliarC01CP(f: FatosC01CP, now: Date): EtapaC01CP {
  const agora = +now;
  if (f.passo === "fim") return { kind: "complete", reason: `${f.tipo}_concluido` };
  if (f.passo === "outro") return cancelar("passo_nao_suportado");
  const inicio = ms(f.inicio);
  if (!Number.isFinite(inicio) || inicio > agora) return cancelar("relogio_incoerente");
  const cliente = ms(f.ultimaDoCliente);
  if (Number.isFinite(cliente) && cliente > inicio) return cancelar("respondeu");
  if (f.toques.some((t) => t.falhou)) return cancelar("toque_anterior_falhou");
  if (f.toques.some((t) => !t.confirmado || !Number.isFinite(ms(t.enviadoEm))))
    return cancelar("toque_anterior_sem_confirmacao");
  const n = f.toques.length + 1;
  if (f.posicao !== n) return cancelar("toque_fora_de_ordem");
  const vence = vencimento(f, n);
  if (vence === null) return { kind: "complete", reason: `${f.tipo}_concluido` };
  const permitido = proximoHorarioPermitidoC01CP(Math.max(vence, agora));
  if (agora < permitido) return adiar(permitido, agora < vence ? "ainda_nao_venceu" : "fora_do_horario");

  const dona = donaDaInscricaoC01CP(f.marca, f.enrollmentId, f.conversa);
  if (dona !== "ok") return cancelar(dona);
  const restricao = restricaoDoContatoC01CP(f.contato);
  if (restricao) return cancelar(restricao);
  if (["closed", "resolved", "archived"].includes(String(f.conversa.status)))
    return cancelar("conversa_encerrada");
  const equipe = ms(f.ultimaDaEquipe);
  if (Number.isFinite(cliente) && !(equipe >= cliente)) return cancelar("equipe_deve_resposta");
  const aberta =
    Number.isFinite(cliente) && agora - cliente < 24 * H - PARAMETROS_C01_CP.janelaMargemMin * MIN;
  if (!aberta && f.passo === "text") return cancelar("janela_fechada_sem_modelo");
  return { kind: "conferir_compra", vence, touch: n, transport: f.passo as PassoDeEnvio };
}

/** A compra pertinente, relida antes de CADA envio. Indisponível nunca libera. */
export function concluirComCompraC01CP(
  etapa: Extract<EtapaC01CP, { kind: "conferir_compra" }>,
  compra: CompraC01CP,
  now: Date,
): DecisaoAcompanhamento {
  if (compra === "ganho") return cancelar("comprou");
  if (compra === "sem_negocio") return cancelar("compra_sem_dado");
  if (compra.status === "confirmado") return cancelar("comprou");
  if (compra.status === "revisao") return cancelar("compra_em_revisao");
  if (compra.status === "nao_comprou_confirmado" && compra.complete)
    return { kind: "send", touch: etapa.touch, transport: etapa.transport };
  const { reconsultaMin, limiteMin } = PARAMETROS_C01_CP.compra;
  const proxima = +now + reconsultaMin * MIN;
  if (proxima > etapa.vence + limiteMin * MIN || proximoHorarioPermitidoC01CP(proxima) !== proxima)
    return cancelar("compra_nao_confirmada");
  return adiar(proxima, "compra_em_coleta");
}

/**
 * O Controle rearma? Só com ele ligado pela pessoa que agora responde, com a conversa assumida por
 * ela, e com mensagem do cliente depois do ciclo anterior. Mais uma bolha da vendedora sem o cliente
 * ter escrito não abre ciclo novo (nada de par novo a cada bolha, nada de ciclo sem fim).
 */
export function deveRearmarControle(
  marca: MarcaC01CP | null,
  conversa: DonaC01CP & { last_inbound_at: string | null },
  userId: string,
): boolean {
  if (!marca || marca.ligado_por_user_id !== userId) return false;
  if (conversa.assignee_kind !== "user" || conversa.assigned_to_user_id !== userId) return false;
  const cliente = ms(conversa.last_inbound_at);
  if (!Number.isFinite(cliente)) return false;
  return marca.ciclo_em === null || cliente > ms(marca.ciclo_em);
}

/** A equipe deve resposta: a última mensagem do cliente não tem resposta de pessoa depois dela. */
export function equipeDeveResposta(ultimaDoCliente: string | null, ultimaDaEquipe: string | null): boolean {
  const cliente = ms(ultimaDoCliente);
  return Number.isFinite(cliente) && !(ms(ultimaDaEquipe) >= cliente);
}

export type FluxoC01CP = { ok: true; pointerId: string; nome: string } | { ok: false; motivo: string };

const TEXTOS_DO_FLUXO = {
    controle: {
      nenhum: "Nenhum fluxo de Controle publicado. A configuração vem antes de ligar.",
      varios: "Há mais de um fluxo de Controle publicado. Deixe só um.",
      aprovacao: "O fluxo de Controle está publicado sem a data de ativação aprovada.",
      gatilho: "O fluxo de Controle precisa começar pelo gatilho manual e parar quando o cliente responde.",
      passos: "O fluxo de Controle só pode ter mensagens de texto fixo ou modelo aprovado.",
      quantidade: "O fluxo de Controle precisa ter exatamente 2 mensagens.",
    },
    pagamento: {
      nenhum: "Nenhum fluxo de Pagamento publicado. A configuração vem antes de ligar.",
      varios: "Há mais de um fluxo de Pagamento publicado. Deixe só um.",
      aprovacao: "O fluxo de Pagamento está publicado sem a data de ativação aprovada.",
      gatilho: "O fluxo de Pagamento precisa começar pelo gatilho manual e parar quando o cliente responde.",
      passos: "O fluxo de Pagamento só pode ter mensagens de texto fixo ou modelo aprovado.",
      quantidade: "O fluxo de Pagamento precisa ter de 1 a 4 mensagens.",
    },
} as const;

/** A forma que o motor sabe cumprir: gatilho manual que para na resposta, só texto fixo ou modelo, um nó por toque. */
export function formaDoFluxoC01CP(tipo: TipoC01CP, triggerConfig: unknown, nodesRaw: unknown): string | null {
  const textos = TEXTOS_DO_FLUXO[tipo];
  const t = (triggerConfig ?? {}) as { kind?: unknown; cancel_on_reply?: unknown };
  if (t.kind !== "manual" || t.cancel_on_reply !== true) return textos.gatilho;
  const nodes = (Array.isArray(nodesRaw) ? nodesRaw : []) as Array<{ type?: string; config?: { mode?: string } }>;
  if (nodes.some((n) => !["trigger", "action", "end"].includes(String(n.type))) ||
      nodes.some((n) => n.type === "action" && n.config?.mode !== "text" && n.config?.mode !== "template"))
    return textos.passos;
  const acoes = nodes.filter((n) => n.type === "action").length;
  // Pagamento aceita menos mensagens que esperas (c01.39): o fluxo de 2 segue valendo até ganhar as novas.
  const cabe = tipo === "controle" ? acoes === PARAMETROS_C01_CP.controle.toques : acoes >= 1 && acoes <= PARAMETROS_C01_CP.pagamento.esperasMin.length;
  if (!cabe) return textos.quantidade;
  return null;
}

export function conferirFluxoC01CP(
  tipo: TipoC01CP,
  rows: Array<{ id: string; name: string; trigger_config: unknown; graph: unknown }>,
): FluxoC01CP {
  const textos = TEXTOS_DO_FLUXO[tipo];
  if (rows.length === 0) return { ok: false, motivo: textos.nenhum };
  if (rows.length > 1) return { ok: false, motivo: textos.varios };
  const { id, name, trigger_config, graph } = rows[0]!;
  const g = (graph ?? {}) as { settings?: { c01_acompanhamento?: { activated_at?: unknown } }; nodes?: unknown };
  if (!g.settings?.c01_acompanhamento?.activated_at) return { ok: false, motivo: textos.aprovacao };
  const forma = formaDoFluxoC01CP(tipo, trigger_config, g.nodes);
  return forma ? { ok: false, motivo: forma } : { ok: true, pointerId: id, nome: name };
}
