/**
 * (C01) Regras puras do catálogo de operações das atendentes (`crm_comercial_consultar`).
 *
 * `avaliarRetomada` é a CÓPIA da regra `avaliar` da retomada automática das 10h e das 16h, que mora no
 * repositório do CRM agêntico (`lab/disparo/retomada.py`). As duas não podem divergir: o teste
 * `tests/unit/c01-comercial-operacoes.test.ts` lê `tests/fixtures/c01-retomada-casos.json`, gerado pela
 * função em Python (`lab/disparo/casos_avaliar.py`), e cobra a mesma resposta caso a caso — e as
 * expressões abaixo idênticas, letra por letra, às de lá. Mudou lá? Regere o arquivo e copie para cá.
 *
 * O GRUPO da retomada NÃO sai do motivo de `avaliar`: ela para no primeiro motivo, e a ordem dela põe
 * `janela_fechando` antes de "a última é do lead" e `ultima_da_equipe`/`t2_suspenso` antes de
 * `acompanhamento`. O grupo calcula cada condição à parte (contrato A0, §3; revisão Codex 08/11).
 *
 * Só funções puras: quem lê o banco é `consultas.ts`.
 */

const HORA = 3_600_000;
const FOLGA = 15 * 60_000;
const SILENCIO = 2 * HORA;
const ENTRE_TOQUES = 3 * HORA;
const CICLO = 24 * HORA;
/** Igual ao `T2_LIGADO` de lá: o segundo toque está suspenso (Lauro, 03/11). */
const T2_LIGADO = false;
/** As rodadas da retomada automática, em Brasília. */
export const RODADAS_DA_RETOMADA = [10, 16] as const;
export const FUSO_C01 = "America/Sao_Paulo";

/** As expressões da regra, LITERAIS como em `retomada.py` (o teste compara com o arquivo de casos). */
export const FONTES_DAS_EXPRESSOES = {
  AUTOMATICA: String.raw`mensagem autom[aá]tica|agradecemos (o |a |seu |sua )?(contato|mensagem)|obrigad[oa] por (entrar em contato|sua mensagem|seu contato)|retornaremos|responderemos|no momento n[aã]o (estamos|podemos|posso)|hor[aá]rio de atendimento|fora do hor[aá]rio`,
  DESPEDIDA: String.raw`me chama|pode me chamar|surgir (alguma |outra )?d[uú]vida|at[eé] (mais|logo|a pr[oó]xima)|bons estudos|boa sorte|por nada|disponha|fico [àa] disposi|estou por aqui|t[oô] por aqui`,
  HORARIO: String.raw`\bhoje\b|amanh[aã]|mais tarde|\b(de|[àa]) noite\b|\b\d{1,2} ?h\b|\b\d{1,2}:\d{2}\b`,
  PROMESSA: String.raw`vou (verificar|confirmar|checar|conferir|ver |consultar|passar)|te (retorno|aviso|falo|chamo)|j[aá] te (retorno|respondo|falo)|assim que (eu )?(tiver|souber)|encaminh\w*\s+(\S+\s+){0,4}?(pr[ao]|para|ao|[àa])\s+(a |o |nossa |nosso )?(equipe|time|setor|atendente|especialista|consultor|consultora|financeiro|suporte|respons[aá]vel|colega)|encaminhei (seu|sua|o seu|a sua) (caso|pedido|d[uú]vida|solicita)`,
  RECUSA: String.raw`^\W*n[aã]o quero\W*$|n[aã]o tenho (mais )?interesse|sem interesse|n[aã]o quero (mais|nada|comprar|o curso|receber|participar)|n[aã]o preciso (mais|disso|do curso)|j[aá] (comprei|sou alun|assinei|me matriculei|paguei)|^\W*(pare|parar|sair|stop|chega)\W*$|\bstop\b|descadastr|par[ae][mr]? de (me )?(mand|envi|cham|lig|perturb)|n[aã]o me (mande|mand[ae]|envi\w*|cham\w*)|sair (da|dessa|desta) lista|me (tira|tire|remov\w*) (da|dessa|desta)|remov[ae] (meu|o meu|esse) (n[uú]mero|contato)|vou (te )?bloque|bloqueei|quero sair\W*$|chega de (mensag|me mand)|tir[ae]m? (o )?meu (telefone|n[uú]mero|contato)|(desse|deste) cadastro`,
} as const;

const PALAVRA = String.raw`[\p{L}\p{N}_]`;
/**
 * Python (`re`, texto) trata letra acentuada como letra em `\b` e `\w`; o JavaScript, não — "à noite"
 * não casaria `\b(de|[àa]) noite\b`. Traduz os três para o Unicode, com a flag `u`.
 */
export function comoNoPython(fonte: string, flags: string): RegExp {
  const traduzida = fonte
    .replace(/\\b/g, `(?:(?<=${PALAVRA})(?!${PALAVRA})|(?<!${PALAVRA})(?=${PALAVRA}))`)
    .replace(/\\w/g, PALAVRA)
    .replace(/\\W/g, String.raw`[^\p{L}\p{N}_]`);
  return new RegExp(traduzida, flags + "u");
}

const AUTOMATICA = comoNoPython(FONTES_DAS_EXPRESSOES.AUTOMATICA, "i");
const DESPEDIDA = comoNoPython(FONTES_DAS_EXPRESSOES.DESPEDIDA, "i");
const HORARIO = comoNoPython(FONTES_DAS_EXPRESSOES.HORARIO, "i");
const PROMESSA = comoNoPython(FONTES_DAS_EXPRESSOES.PROMESSA, "i");
const RECUSA = comoNoPython(FONTES_DAS_EXPRESSOES.RECUSA, "im");

/** O que a regra lê de uma conversa — os mesmos nomes do dicionário de `retomada.py`. */
export interface ConversaDaRetomada {
  telefone: string | null;
  ultima_lead: string;
  status: string;
  is_group: boolean;
  demanda_aberta: boolean;
  atribuida: boolean;
  trava: boolean;
  direction: string;
  sent_via: string | null;
  ultima_em: string;
  interativo: string | null;
  retomada: string | null;
  texto: string | null;
  entregue: boolean;
  texto_marina: string | null;
  /** Última mensagem que a Marina mandou de fato (via IA, sem ser retomada); só a promessa usa. */
  texto_ia?: string | null;
  texto_lead: string | null;
  t1_neste_silencio: boolean;
  ultimo_t1: string | null;
  acompanhamento: boolean;
  caso: boolean;
  equipe_24h: boolean;
  fila: boolean;
  retorno: string | null;
  proxima_acao: string | null;
}

export type Toque = "T1" | "T2" | null;

const ms = (iso: string): number => Date.parse(iso);

/** A data de Brasília (`AAAA-MM-DD`) de um instante. */
export function dataEmBrasilia(instante: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: FUSO_C01,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instante);
}

/** `retorno_combinado` de hoje em diante (Brasília). Valor que não é data conta como combinado: na dúvida, protege. */
function retornoVale(retorno: string | null, agora: Date): boolean {
  if (!retorno) return false;
  const dia = retorno.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return true;
  return dia >= dataEmBrasilia(agora);
}

function modeloSemResposta(c: ConversaDaRetomada, modelo24h: Readonly<Record<string, string>>): boolean {
  const quando = c.telefone ? modelo24h[c.telefone] : undefined;
  return quando !== undefined && ms(quando) > ms(c.ultima_lead);
}

/** Cópia de `avaliar` (retomada.py): o toque que a automática daria e o PRIMEIRO motivo que ela encontra. */
export function avaliarRetomada(
  c: ConversaDaRetomada,
  agora: Date,
  modelo24h: Readonly<Record<string, string>> = {},
): [Toque, string] {
  const t = agora.getTime();
  if (ms(c.ultima_lead) + CICLO - t < FOLGA) return [null, "janela_fechando"];
  if (!["open", "ai_handling"].includes(c.status) || c.is_group || !c.demanda_aberta) {
    return [null, "fora_do_atendimento"];
  }
  if (c.direction !== "outbound") return [null, "ultima_do_lead"];
  const idade = t - ms(c.ultima_em);
  let toque: Toque;
  if (c.retomada === "T2") return [null, "ja_teve_T2"];
  if (c.retomada === "T1") {
    if (DESPEDIDA.test(c.texto_marina ?? "")) return [null, "despedida_so_T1"];
    if (!c.entregue) return [null, "T1_nao_entregue"];
    if (idade < ENTRE_TOQUES) return [null, "T1_nesta_rodada"];
    if (!T2_LIGADO) return [null, "t2_suspenso"];
    toque = "T2";
  } else {
    if (c.sent_via !== "ai") {
      return [null, c.sent_via === "user" ? "ultima_da_equipe" : "ultima_nao_e_da_marina"];
    }
    if (idade < SILENCIO) return [null, "menos_de_2h"];
    if (c.interativo === "flow") return [null, "formulario"];
    if (PROMESSA.test(c.texto ?? "")) return [null, "promessa_de_retorno"];
    if (c.t1_neste_silencio) return [null, "ja_teve_T1"];
    if (c.ultimo_t1 && t - ms(c.ultimo_t1) < CICLO) return [null, "ciclo_24h"];
    toque = "T1";
  }
  const exclusoes: Array<[string, boolean]> = [
    ["acompanhamento", c.acompanhamento],
    ["caso_com_equipe", c.caso],
    ["equipe_nas_24h", c.equipe_24h],
    ["atribuida_ou_humano", c.atribuida || c.trava],
    ["retorno_combinado", retornoVale(c.retorno, agora)],
    ["horario_na_proxima_acao", HORARIO.test(c.proxima_acao ?? "")],
    ["lead_recusou", RECUSA.test(c.texto_lead ?? "")],
    ["turno_na_fila", c.fila],
    ["modelo_sem_resposta", modeloSemResposta(c, modelo24h)],
    ["resposta_automatica", AUTOMATICA.test(c.texto_lead ?? "")],
  ];
  for (const [motivo, sim] of exclusoes) if (sim) return [null, motivo];
  return [toque, "ok"];
}

/** O que mais protege a conversa além da regra (lido no CRM, não pela automática). */
export interface ProtecoesExtras {
  /** Retorno marcado pelo agente (`cron_jobs` de `followup_turn`), com o horário. */
  retorno_agendado_em: string | null;
}

/**
 * TODAS as proteções que valem, cada uma calculada à parte — não só a primeira. A ordem é a de
 * exibição. "Formulário" só conta quando a última mensagem é da Marina, como na regra. "Promessa" conta
 * também na última mensagem da Marina (`texto_ia`): uma mensagem do sistema depois da promessa não a
 * desfaz (revisão Codex da A1, 08/11).
 */
export function protecoesDaRetomada(
  c: ConversaDaRetomada,
  agora: Date,
  modelo24h: Readonly<Record<string, string>> = {},
  extras: ProtecoesExtras = { retorno_agendado_em: null },
): string[] {
  const daMarina = c.direction === "outbound" && c.sent_via === "ai" && c.retomada === null;
  const todas: Array<[string, boolean]> = [
    ["acompanhamento", c.acompanhamento],
    ["caso_com_equipe", c.caso],
    ["atribuida_ou_humano", c.atribuida || c.trava],
    ["retorno_agendado", extras.retorno_agendado_em !== null],
    ["retorno_combinado", retornoVale(c.retorno, agora)],
    ["horario_na_proxima_acao", HORARIO.test(c.proxima_acao ?? "")],
    ["lead_recusou", RECUSA.test(c.texto_lead ?? "")],
    ["turno_na_fila", c.fila],
    ["promessa_de_retorno", (daMarina && PROMESSA.test(c.texto ?? "")) || PROMESSA.test(c.texto_ia ?? "")],
    ["formulario", daMarina && c.interativo === "flow"],
    ["resposta_automatica", AUTOMATICA.test(c.texto_lead ?? "")],
    ["modelo_sem_resposta", modeloSemResposta(c, modelo24h)],
  ];
  return todas.filter(([, sim]) => sim).map(([motivo]) => motivo);
}

/** A próxima rodada da retomada automática (10h ou 16h de Brasília) depois de `agora`. */
export function proximaRodada(agora: Date): Date {
  // Brasília não tem horário de verão desde 2019: −03:00 fixo.
  const hoje = dataEmBrasilia(agora);
  for (const h of RODADAS_DA_RETOMADA) {
    const r = new Date(`${hoje}T${String(h).padStart(2, "0")}:00:00-03:00`);
    if (r.getTime() > agora.getTime()) return r;
  }
  const amanha = dataEmBrasilia(new Date(agora.getTime() + 24 * HORA));
  return new Date(`${amanha}T${String(RODADAS_DA_RETOMADA[0]).padStart(2, "0")}:00:00-03:00`);
}

export type GrupoDaRetomada = "responder_primeiro" | "protegida" | "automatica_cuida" | "para_avaliar";

export interface ClassificacaoDaRetomada {
  grupo: GrupoDaRetomada;
  motivo_da_automatica: string;
  protecoes: string[];
  janela_fecha_em: string;
  urgente: boolean;
}

/** O grupo da conversa na operação `retomada` (contrato A0, §3). */
export function classificarRetomada(
  c: ConversaDaRetomada,
  agora: Date,
  modelo24h: Readonly<Record<string, string>> = {},
  extras: ProtecoesExtras = { retorno_agendado_em: null },
): ClassificacaoDaRetomada {
  const [, motivo] = avaliarRetomada(c, agora, modelo24h);
  const protecoes = protecoesDaRetomada(c, agora, modelo24h, extras);
  const fecha = ms(c.ultima_lead) + CICLO;
  const base = {
    motivo_da_automatica: motivo,
    protecoes,
    janela_fecha_em: new Date(fecha).toISOString(),
    urgente: fecha - agora.getTime() < 2 * HORA,
  };
  if (c.direction !== "outbound") return { grupo: "responder_primeiro", ...base };
  if (protecoes.length > 0) return { grupo: "protegida", ...base };
  const automaticaAlcanca = fecha - FOLGA > proximaRodada(agora).getTime();
  if ((motivo === "ok" || motivo === "menos_de_2h") && automaticaAlcanca) {
    return { grupo: "automatica_cuida", ...base };
  }
  if (motivo === "ja_teve_T1" || motivo === "T1_nesta_rodada") return { grupo: "automatica_cuida", ...base };
  return { grupo: "para_avaliar", ...base };
}

// ---------------------------------------------------------------------------
// Fila (OP01)
// ---------------------------------------------------------------------------

export type MotivoDaFila = "janela_fechando" | "retorno_atrasado" | "retorno_hoje" | "caso_com_equipe" | "esperando_resposta";

const ORDEM_DA_FILA: Record<MotivoDaFila, number> = {
  janela_fechando: 0,
  retorno_atrasado: 1,
  retorno_hoje: 2,
  caso_com_equipe: 3,
  esperando_resposta: 4,
};

export interface SinaisDaFila {
  /** A bola está com a C01: a última do lead depois da última saída. */
  esperando: boolean;
  /** Fim da janela de 24 h (última do lead + 24 h), se houver entrada. */
  janela_fecha_em: string | null;
  caso_aberto: boolean;
  /** Retorno marcado (agendado ou combinado) para hoje, no fuso de Brasília. */
  retorno_hoje: boolean;
  /** Retorno de um dia anterior ao de hoje, no fuso de Brasília. */
  retorno_atrasado?: boolean;
  /** Desde quando espera (régua da fila do inbox). */
  esperando_desde: string | null;
}

/** O motivo principal (exclusivo) de um item da fila; `null` = nada pendente da C01 agora. */
export function motivoDaFila(s: SinaisDaFila, agora: Date): MotivoDaFila | null {
  const fechando =
    s.esperando && s.janela_fecha_em !== null && ms(s.janela_fecha_em) - agora.getTime() < 2 * HORA;
  if (fechando) return "janela_fechando";
  if (s.retorno_atrasado) return "retorno_atrasado";
  if (s.retorno_hoje) return "retorno_hoje";
  if (s.caso_aberto) return "caso_com_equipe";
  if (s.esperando) return "esperando_resposta";
  return null;
}

/** Ordem explícita da fila: motivo, depois quem espera há mais tempo; empate pelo id (página estável). */
export function compararFila(
  a: { motivo: MotivoDaFila; esperando_desde: string | null; conversa_id: string },
  b: { motivo: MotivoDaFila; esperando_desde: string | null; conversa_id: string },
): number {
  const m = ORDEM_DA_FILA[a.motivo] - ORDEM_DA_FILA[b.motivo];
  if (m !== 0) return m;
  const ta = a.esperando_desde ? ms(a.esperando_desde) : Number.POSITIVE_INFINITY;
  const tb = b.esperando_desde ? ms(b.esperando_desde) : Number.POSITIVE_INFINITY;
  if (ta !== tb) return ta - tb;
  return a.conversa_id < b.conversa_id ? -1 : a.conversa_id > b.conversa_id ? 1 : 0;
}

/** "há 3 h", "há 25 min", "há 2 dias": para a atendente, não para o modelo calcular. */
export function haQuanto(iso: string | null, agora: Date): string | null {
  if (!iso) return null;
  const min = Math.max(0, Math.round((agora.getTime() - ms(iso)) / 60_000));
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.round(h / 24)} dias`;
}

/** Hora de Brasília legível ("08/11 16:40"). */
export function horaEmBrasilia(iso: string | null): string | null {
  if (!iso) return null;
  const p = new Intl.DateTimeFormat("pt-BR", {
    timeZone: FUSO_C01,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(iso));
  const v = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${v("day")}/${v("month")} ${v("hour")}:${v("minute")}`;
}

/** Primeiro nome, sem telefone nem sobrenome: o mínimo para a atendente reconhecer a conversa. */
export function primeiroNome(nome: string | null | undefined): string | null {
  const tok = (nome ?? "").trim().split(/\s+/)[0];
  return tok ? tok : null;
}

/** Texto cortado para caber na resposta, avisando o corte. */
export function cortar(texto: string | null | undefined, max: number): string | null {
  if (!texto) return null;
  const limpo = texto.replace(/\s+/g, " ").trim();
  return limpo.length > max ? `${limpo.slice(0, max - 1)}…` : limpo;
}
