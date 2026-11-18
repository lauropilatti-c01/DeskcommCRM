/**
 * (C01, -c01.16) O CASO ABERTO GANHA UMA RESPONSÁVEL — e ela é avisada no celular.
 *
 * O caso aparece na Central para a equipe toda (`caso-na-central.handler.ts`),
 * sem dono e sem tocar em celular nenhum: com duas atendentes, cada uma achava
 * que a outra estava olhando. Este consumidor de `ai.case_opened` distribui:
 *
 *   - negócio do caso já com uma pessoa responsável: fica com ela, e ela recebe
 *     o push "Caso para você" (`destino-do-push.ts`);
 *   - negócio sem pessoa responsável: vai para a atendente (papel `agent`,
 *     convite aceito, não revogada) com MENOS casos esperando gente; empate, a
 *     que recebeu negócio há mais tempo; empate de novo, a ordem do id. A troca
 *     de dono dispara `lead.assigned`, e o push de negócio atribuído já diz que
 *     é um caso;
 *   - nenhuma atendente: nada muda (a Central continua sendo o aviso);
 *   - (revisão da junção da 1.86, achado 3) caso sem negócio aberto (cliente
 *     só com negócio ganho, o aluno que já comprou e volta com dúvida, ou sem
 *     negócio nenhum): a mesma regra escolhe a atendente da vez, que recebe o
 *     push "Caso para você" só se vê a conversa (`enviarPushAQuemVeAConversa`,
 *     como no achado 5). Nenhum negócio nem etapa muda: a escolha fica no
 *     próprio caso (`context_snapshot.c01_atendente`), que entra na carga e na
 *     vez das próximas escolhas. Decisão do Lauro de 20/10: os casos para a
 *     equipe se distribuem entre as atendentes, alternando, com push. Como a
 *     conversa não é atribuída, a vez é só de quem VÊ a conversa
 *     (`veAConversa`); ninguém vê = só a Central.
 *
 * Só para caso que espera gente (`awaiting_human`). A atribuição só pega negócio
 * ainda sem pessoa (`owner_user_id is null`): duas aberturas ao mesmo tempo não
 * tiram o negócio de quem o recebeu primeiro. A IA continua atendendo: o motor
 * não lê o dono do negócio. Desliga com `CASOS_PARA_ATENDENTES=desligado`.
 *
 * O negócio do caso: `openCase` (do autor) nunca preenche `agent_cases.lead_id`
 * (na produção, todos os casos têm `lead_id` nulo); o caso ancora na conversa.
 * Sem `lead_id`, vale o negócio aberto do contato da conversa (`negocioDoCaso`).
 * A carga de cada atendente segue o mesmo caminho.
 *
 * A dona que já existia só recebe o push daqui se for da equipe agora, e se não
 * houver prova de que o aviso já foi enfileirado (`avisoJaEnfileirado`): o
 * worker que atribuiu e caiu antes de marcar o evento consumido volta aqui e
 * acha a dona, mas o push dela já saiu pelo `lead.assigned` da troca. Sem
 * prova, manda: aviso repetido é melhor que nenhum.
 */
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { comTravaDaDistribuicao } from "./trava-da-distribuicao";
import { env } from "@/lib/env";
import type { EventHandler, EventRow, HandlerResult } from "@/lib/event-log/dispatcher";
import { resolveActiveLeadForContact, type LeadCandidate } from "@/lib/leads/active-lead";
import type { LeadStatus } from "@/lib/types/leads";
import { membrosAtivos, pushDoCasoAtribuido, type AdminDoPush } from "@/lib/notifications/destino-do-push";
import { vapidPronto } from "@/lib/notifications/vapid";
import { enviarPushAQuemVeAConversa, enviarPushAoUsuario } from "@/lib/notifications/web_push";
import { createAdminClient } from "@/lib/supabase/admin";

export const CASO_PARA_ATENDENTE_KEY = "c01.caso-para-atendente";
const ESPERA_MS = 60 * 1000;
const TAMANHO_PAGINA = 200;
const TAMANHO_LOTE_IDS = 50;
type Pagina = { data: unknown[] | null; error: { message: string } | null };

/** Cursor por chave estável: não depende do teto silencioso do PostgREST. */
async function todasAsPaginas(
  consultar: (depois: string | null) => PromiseLike<Pagina>,
  chave = "id",
): Promise<Pagina> {
  const linhas: unknown[] = [];
  let depois: string | null = null;
  for (;;) {
    const pagina = await consultar(depois);
    if (pagina.error) return { data: null, error: pagina.error };
    const dados = pagina.data ?? [];
    if (dados.length === 0) return { data: linhas, error: null };
    const ultimo = (dados[dados.length - 1] as Record<string, unknown>)[chave];
    if (typeof ultimo !== "string" || (depois !== null && ultimo <= depois)) {
      return { data: null, error: { message: "paginação sem avanço; distribuição não executada" } };
    }
    linhas.push(...dados);
    depois = ultimo;
    // Não usar length < tamanho: o servidor pode impor um teto menor.
  }
}

function lotes(ids: readonly string[]): string[][] {
  const partes: string[][] = [];
  for (let i = 0; i < ids.length; i += TAMANHO_LOTE_IDS) partes.push(ids.slice(i, i + TAMANHO_LOTE_IDS));
  return partes;
}


const resultado = (status: HandlerResult["status"], detail?: string): HandlerResult => ({
  consumer_key: CASO_PARA_ATENDENTE_KEY,
  status,
  detail,
});
const tentarDeNovo = (detail: string): HandlerResult => ({
  consumer_key: CASO_PARA_ATENDENTE_KEY,
  status: "retry",
  retry_at: new Date(Date.now() + ESPERA_MS).toISOString(),
  detail,
});

export function distribuicaoLigada(valor: string | undefined = env.CASOS_PARA_ATENDENTES): boolean {
  return (valor ?? "").trim().toLowerCase() !== "desligado";
}

/**
 * A atendente da vez. `abertos`: casos esperando gente por pessoa; `ultima`:
 * quando cada uma recebeu negócio pela última vez (ISO; ausente = nunca).
 */
export function escolherAtendente(
  elegiveis: readonly string[],
  abertos: ReadonlyMap<string, number>,
  ultima: ReadonlyMap<string, string>,
): string | null {
  if (elegiveis.length === 0) return null;
  return [...elegiveis].sort((a, b) => {
    const ca = abertos.get(a) ?? 0;
    const cb = abertos.get(b) ?? 0;
    if (ca !== cb) return ca - cb;
    const ua = ultima.get(a) ?? "";
    const ub = ultima.get(b) ?? "";
    if (ua !== ub) return ua < ub ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  })[0] ?? null;
}

type Admin = ReturnType<typeof createAdminClient>;
type Trava = { conferir: () => Promise<void>; signal: AbortSignal };
type Caso = {
  status?: string;
  lead_id?: string | null;
  conversation_id?: string | null;
  opened_at?: string | null;
  summary?: string | null;
  context_snapshot?: Record<string, unknown> | null;
};
/** A atendente da vez de um caso sem negócio aberto, guardada no próprio caso. */
type VezNoCaso = { user_id: string; em: string };
const vezNoCaso = (v: unknown): VezNoCaso | null =>
  typeof v === "object" && v !== null && typeof (v as VezNoCaso).user_id === "string" && typeof (v as VezNoCaso).em === "string"
    ? (v as VezNoCaso)
    : null;
/**
 * A atendente (papel `agent`) vê a conversa? A mesma regra de
 * `fn_can_view_conversation` (migration 0035) para esse papel: a conversa dela
 * sempre; com `visibility_mode` `all`, todas; com `own_and_unassigned` (o
 * padrão), também as sem dono; com `own`, só as dela. O push ainda passa pela
 * função do banco (`enviarPushAQuemVeAConversa`), que tem a última palavra.
 */
export function veAConversa(modo: string | null | undefined, atribuidaA: string | null, atendente: string): boolean {
  if (atribuidaA === atendente) return true;
  const m = modo ?? "own_and_unassigned";
  if (m === "all") return true;
  if (m === "own_and_unassigned") return atribuidaA === null;
  return false;
}

/** O que a anonimização (migrations 0370 e 0483) grava no resumo: snapshot apagado não se regrava. */
const RESUMO_ANONIMIZADO = "[resumo anonimizado]";
type Negocio = { id: string; owner_user_id: string | null; assigned_at: string | null };
type Falha = { erro: string };
const falhou = (v: unknown): v is Falha => typeof v === "object" && v !== null && "erro" in v;

/** Negócio aberto de um contato, com o que a regra de escolha e a distribuição leem. */
type NegocioAberto = Negocio & {
  organization_id: string;
  contact_id: string;
  pipeline_id: string;
  status: LeadStatus;
  last_activity_at: string | null;
  created_at: string;
};
const COLUNAS_DO_NEGOCIO =
  "id, organization_id, contact_id, pipeline_id, status, last_activity_at, created_at, owner_user_id, assigned_at";

/**
 * Qual dos negócios abertos do contato é o do caso: a mesma regra com que o
 * motor move o card (`resolveActiveLeadForContact`): o único aberto; senão o do
 * funil padrão; senão o de atividade mais recente (`last_activity_at`, que só
 * anda com interação; `updated_at` anda com qualquer escrita, inclusive de
 * sistema, e `created_at` daria o negócio mais novo, não o que está em
 * conversa); empate = nenhum. Assim o caso fica no mesmo card que a IA mexe.
 */
function negocioDoContato(abertos: readonly NegocioAberto[], funilPadrao: string | null): NegocioAberto | null {
  if (abertos.length === 0) return null;
  const candidatos: LeadCandidate[] = abertos.map((l) => ({
    id: l.id,
    organization_id: l.organization_id,
    pipeline_id: l.pipeline_id,
    status: l.status,
    last_activity_at: l.last_activity_at,
    created_at: l.created_at,
  }));
  const alvo = resolveActiveLeadForContact(candidatos, { defaultPipelineId: funilPadrao });
  return alvo.routed ? (abertos.find((l) => l.id === alvo.leadId) ?? null) : null;
}

async function funilPadraoDa(admin: Admin, org: string): Promise<string | null | Falha> {
  const { data, error } = await admin
    .from("crm_pipelines")
    .select("id")
    .eq("organization_id", org)
    .eq("is_default", true)
    .eq("is_archived", false)
    .limit(1)
    .maybeSingle();
  if (error) return { erro: `leitura do funil padrão falhou: ${error.message}` };
  return (data as { id?: string } | null)?.id ?? null;
}

/**
 * O negócio do caso: o `lead_id`, se vier; senão, o negócio aberto do contato da
 * conversa (`negocioDoContato`). `null` = sem negócio (ou ambíguo); `{ erro }` =
 * leitura que falhou.
 */
async function negocioDoCaso(admin: Admin, org: string, caso: Caso): Promise<Negocio | null | Falha> {
  if (caso.lead_id) {
    const { data, error } = await admin
      .from("crm_leads")
      .select("id, owner_user_id, assigned_at")
      .eq("organization_id", org)
      .eq("id", caso.lead_id)
      .maybeSingle();
    if (error) return { erro: `leitura do negócio falhou: ${error.message}` };
    return (data as Negocio | null) ?? null;
  }
  if (!caso.conversation_id) return null;
  const { data: conversa, error: erroDaConversa } = await admin
    .from("conversations")
    .select("contact_id")
    .eq("organization_id", org)
    .eq("id", caso.conversation_id)
    .maybeSingle();
  if (erroDaConversa) return { erro: `leitura da conversa falhou: ${erroDaConversa.message}` };
  const contato = (conversa as { contact_id?: string | null } | null)?.contact_id ?? null;
  if (!contato) return null;
  const { data: abertos, error: erroDosNegocios } = await admin
    .from("crm_leads")
    .select(COLUNAS_DO_NEGOCIO)
    .eq("organization_id", org)
    .eq("contact_id", contato)
    .eq("status", "open");
  if (erroDosNegocios) return { erro: `leitura dos negócios falhou: ${erroDosNegocios.message}` };
  const linhas = (abertos ?? []) as NegocioAberto[];
  let funilPadrao: string | null = null;
  if (linhas.length > 1) {
    const f = await funilPadraoDa(admin, org);
    if (falhou(f)) return f;
    funilPadrao = f;
  }
  const n = negocioDoContato(linhas, funilPadrao);
  return n ? { id: n.id, owner_user_id: n.owner_user_id ?? null, assigned_at: n.assigned_at ?? null } : null;
}

/**
 * Casos esperando gente por atendente. O caso chega ao negócio pelo `lead_id`
 * ou, como na produção, pela conversa: conta só para a dona do negócio que
 * `negocioDoContato` escolhe (o mesmo que a distribuição usaria), e não para
 * todas as donas de negócios abertos do contato. O caso que está sendo
 * distribuído não conta.
 */
async function cargas(
  admin: Admin,
  org: string,
  caseId: string,
  elegiveis: readonly string[],
): Promise<Map<string, number> | Falha> {
  const { data, error } = await todasAsPaginas((depois) => {
    const q = admin.from("agent_cases")
      .select("id, lead_id, conversation_id, c01_atendente:context_snapshot->c01_atendente")
      .eq("organization_id", org).eq("status", "awaiting_human")
      .order("id", { ascending: true }).limit(TAMANHO_PAGINA);
    return depois ? q.gt("id", depois) : q;
  });
  if (error) return { erro: `leitura dos casos falhou: ${error.message}` };
  const casos = (
    (data ?? []) as { id: string; lead_id: string | null; conversation_id: string | null; c01_atendente?: unknown }[]
  ).filter((c) => c.id !== caseId);
  const leadIds = [...new Set(casos.flatMap((c) => (c.lead_id ? [c.lead_id] : [])))];
  const convIds = [...new Set(casos.flatMap((c) => (!c.lead_id && c.conversation_id ? [c.conversation_id] : [])))];

  const donoDoNegocio = new Map<string, string>();
  for (const ids of lotes(leadIds)) {
    const { data: donos, error: erroDosDonos } = await admin
      .from("crm_leads")
      .select("id, owner_user_id")
      .eq("organization_id", org)
      .in("id", ids);
    if (erroDosDonos) return { erro: `leitura das cargas falhou: ${erroDosDonos.message}` };
    for (const d of (donos ?? []) as { id: string; owner_user_id: string }[]) donoDoNegocio.set(d.id, d.owner_user_id);
  }
  const contatoDaConversa = new Map<string, string>();
  const donaDoContato = new Map<string, string>();
  for (const ids of lotes(convIds)) {
    const { data: conversas, error: erroDasConversas } = await admin
      .from("conversations")
      .select("id, contact_id")
      .eq("organization_id", org)
      .in("id", ids);
    if (erroDasConversas) return { erro: `leitura das conversas falhou: ${erroDasConversas.message}` };
    for (const c of (conversas ?? []) as { id: string; contact_id: string | null }[]) {
      if (c.contact_id) contatoDaConversa.set(c.id, c.contact_id);
    }
  }
  const contatos = [...new Set(contatoDaConversa.values())];
  for (const ids of lotes(contatos)) {
      const { data: negocios, error: erroDosNegocios } = await todasAsPaginas((depois) => {
        const q = admin.from("crm_leads").select(COLUNAS_DO_NEGOCIO)
          .eq("organization_id", org).in("contact_id", ids).eq("status", "open")
          .order("id", { ascending: true }).limit(TAMANHO_PAGINA);
        return depois ? q.gt("id", depois) : q;
      });
      if (erroDosNegocios) return { erro: `leitura das cargas falhou: ${erroDosNegocios.message}` };
      const porContato = new Map<string, NegocioAberto[]>();
      for (const n of (negocios ?? []) as NegocioAberto[]) {
        porContato.set(n.contact_id, [...(porContato.get(n.contact_id) ?? []), n]);
      }
      let funilPadrao: string | null = null;
      if ([...porContato.values()].some((ls) => ls.length > 1)) {
        const f = await funilPadraoDa(admin, org);
        if (falhou(f)) return f;
        funilPadrao = f;
      }
      for (const [contato, abertos] of porContato) {
        const dona = negocioDoContato(abertos, funilPadrao)?.owner_user_id ?? null;
        if (dona && elegiveis.includes(dona)) donaDoContato.set(contato, dona);
      }
  }

  const abertos = new Map<string, number>();
  for (const c of casos) {
    // Caso sem negócio aberto que o rodízio deu a alguém: conta para ela.
    const daVez = vezNoCaso(c.c01_atendente)?.user_id;
    const dona =
      (c.lead_id
        ? donoDoNegocio.get(c.lead_id)
        : donaDoContato.get(contatoDaConversa.get(c.conversation_id ?? "") ?? "")) ??
      (daVez && elegiveis.includes(daVez) ? daVez : undefined);
    if (dona) abertos.set(dona, (abertos.get(dona) ?? 0) + 1);
  }
  return abertos;
}

/**
 * Prova de que o "Caso para você" desta dona já foi enfileirado: um
 * `lead.assigned` do negócio, de ninguém para ela, emitido depois da abertura do
 * caso. A troca que este consumidor faz (só pega negócio sem dono) gera
 * exatamente esse evento, na mesma transação (`fn_emit_event_on_lead_change`), e
 * o push desse evento sai como "Caso para você" porque o caso espera gente.
 * Não serve a hora da atribuição (`assigned_at`): a API a renova quando um PATCH
 * reenvia o mesmo dono, sem `lead.assigned` nenhum, e o único aviso seria calado.
 */
async function avisoJaEnfileirado(
  admin: Admin,
  org: string,
  leadId: string,
  dona: string,
  abertoEm: string | null | undefined,
): Promise<boolean | Falha> {
  if (!abertoEm) return false;
  const { data, error } = await admin
    .from("event_log")
    .select("id")
    .eq("organization_id", org)
    .eq("event_type", "lead.assigned")
    .eq("entity_kind", "lead")
    .eq("entity_id", leadId)
    .eq("payload->>to_user_id", dona)
    .is("payload->>from_user_id", null)
    .gte("created_at", abertoEm)
    .limit(1);
  if (error) return { erro: `leitura dos eventos do negócio falhou: ${error.message}` };
  return ((data ?? []) as unknown[]).length > 0;
}

/**
 * A atendente da vez pela regra de `escolherAtendente`: as atendentes ativas
 * (papel `agent`, convite aceito, não revogada), a carga de cada uma e quando
 * cada uma recebeu caso pela última vez (negócio atribuído ou caso sem negócio
 * dado pelo rodízio). `podeReceber` tira da vez quem não pode ficar com o caso
 * (a carga continua contando todas). `null` = nenhuma atendente;
 * `"ninguem_pode"` = há atendentes, mas `podeReceber` recusou todas.
 */
async function atendenteDaVez(
  admin: Admin,
  org: string,
  caseId: string,
  podeReceber: (atendente: string) => boolean = () => true,
): Promise<string | null | "ninguem_pode" | Falha> {
  const { data: membros, error: erroDosMembros } = await todasAsPaginas((depois) => {
    const q = admin.from("user_organizations").select("user_id")
      .eq("organization_id", org).eq("role", "agent")
      .not("accepted_at", "is", null).is("revoked_at", null)
      .order("user_id", { ascending: true }).limit(TAMANHO_PAGINA);
    return depois ? q.gt("user_id", depois) : q;
  }, "user_id");
  if (erroDosMembros) return { erro: `leitura da equipe falhou: ${erroDosMembros.message}` };
  const elegiveis = ((membros ?? []) as { user_id: string }[]).map((m) => m.user_id);
  if (elegiveis.length === 0) return null;

  const abertos = await cargas(admin, org, caseId, elegiveis);
  if (falhou(abertos)) return abertos;
  const ultima = new Map<string, string>();
  const { data: recentes, error: erroDosRecentes } = await todasAsPaginas((depois) => {
    const q = admin.from("crm_leads").select("id, owner_user_id, assigned_at")
      .eq("organization_id", org).not("owner_user_id", "is", null).not("assigned_at", "is", null)
      .order("id", { ascending: true }).limit(TAMANHO_PAGINA);
    return depois ? q.gt("id", depois) : q;
  });
  if (erroDosRecentes) return { erro: `leitura das atribuições falhou: ${erroDosRecentes.message}` };
  for (const r of (recentes ?? []) as { owner_user_id: string; assigned_at: string }[]) {
    if (elegiveis.includes(r.owner_user_id) && r.assigned_at > (ultima.get(r.owner_user_id) ?? "")) ultima.set(r.owner_user_id, r.assigned_at);
  }
  const { data: vezes, error: erroDasVezes } = await todasAsPaginas((depois) => {
    const q = admin.from("agent_cases").select("id, c01_atendente:context_snapshot->c01_atendente")
      .eq("organization_id", org).not("context_snapshot->c01_atendente", "is", null)
      .order("id", { ascending: true }).limit(TAMANHO_PAGINA);
    return depois ? q.gt("id", depois) : q;
  });
  if (erroDasVezes) return { erro: `leitura do rodízio dos casos falhou: ${erroDasVezes.message}` };
  for (const v of (vezes ?? []) as { c01_atendente?: unknown }[]) {
    const vez = vezNoCaso(v.c01_atendente);
    if (vez && elegiveis.includes(vez.user_id) && vez.em > (ultima.get(vez.user_id) ?? "")) ultima.set(vez.user_id, vez.em);
  }
  const candidatas = elegiveis.filter(podeReceber);
  if (candidatas.length === 0) return "ninguem_pode";
  return escolherAtendente(candidatas, abertos, ultima);
}

/** Quem vê a conversa, para a vez do caso sem negócio. `null` = a conversa não existe. */
async function visibilidadeDaConversa(
  admin: Admin,
  org: string,
  conversa: string,
): Promise<((atendente: string) => boolean) | null | Falha> {
  const { data: conv, error: erroDaConversa } = await admin
    .from("conversations")
    .select("assigned_to_user_id")
    .eq("organization_id", org)
    .eq("id", conversa)
    .maybeSingle();
  if (erroDaConversa) return { erro: `leitura da conversa falhou: ${erroDaConversa.message}` };
  if (!conv) return null;
  const { data: organizacao, error: erroDaOrganizacao } = await admin
    .from("organizations")
    .select("visibility_mode:settings->>visibility_mode")
    .eq("id", org)
    .maybeSingle();
  if (erroDaOrganizacao) return { erro: `leitura da organização falhou: ${erroDaOrganizacao.message}` };
  const modo = (organizacao as { visibility_mode?: string | null } | null)?.visibility_mode ?? null;
  const atribuidaA = (conv as { assigned_to_user_id?: string | null }).assigned_to_user_id ?? null;
  return (atendente) => veAConversa(modo, atribuidaA, atendente);
}

/**
 * Caso sem negócio aberto: a atendente da vez, guardada no caso, recebe o push
 * se vê a conversa. Nova tentativa do mesmo evento reaproveita a que já foi
 * guardada e manda o aviso de novo (aviso repetido é melhor que nenhum).
 */
async function semNegocio(admin: Admin, org: string, caseId: string, c: Caso, trava: Trava): Promise<HandlerResult> {
  const conversa = c.conversation_id;
  if (!conversa) return resultado("skipped", "caso_sem_negocio:sem_conversa");
  let vez = vezNoCaso(c.context_snapshot?.c01_atendente);
  if (!vez) {
    if (c.summary === RESUMO_ANONIMIZADO) return resultado("skipped", "caso_sem_negocio:anonimizado");
    const ve = await visibilidadeDaConversa(admin, org, conversa);
    if (falhou(ve)) return tentarDeNovo(ve.erro);
    if (!ve) return resultado("skipped", "caso_sem_negocio:sem_conversa");
    const escolhida = await atendenteDaVez(admin, org, caseId, ve);
    if (falhou(escolhida)) return tentarDeNovo(escolhida.erro);
    if (!escolhida) return resultado("skipped", "caso_sem_negocio:sem_atendente");
    if (escolhida === "ninguem_pode") return resultado("skipped", "caso_sem_negocio:ninguem_ve_a_conversa");
    const nova: VezNoCaso = { user_id: escolhida, em: new Date().toISOString() };
    // Só grava se ninguém gravou antes e o caso não foi anonimizado entre a
    // leitura e a escrita (a anonimização zera o snapshot: regravá-lo traria de
    // volta as falas apagadas). `updated_at` fica: o vigia de casos parados o lê
    // como "alguém da equipe encostou".
    await trava.conferir();
    const { data: gravados, error: erroDaGravacao } = await admin
      .from("agent_cases")
      .update({ context_snapshot: { ...(c.context_snapshot ?? {}), c01_atendente: nova } })
      .eq("organization_id", org)
      .eq("id", caseId)
      .is("context_snapshot->c01_atendente", null)
      .neq("summary", RESUMO_ANONIMIZADO)
      .select("id").abortSignal(trava.signal);
    if (erroDaGravacao) return tentarDeNovo(`gravação da atendente do caso falhou: ${erroDaGravacao.message}`);
    if ((gravados ?? []).length === 0) return tentarDeNovo("o caso mudou entre a leitura e a gravação da atendente");
    vez = nova;
  }
  if (!vapidPronto()) return resultado("skipped", "sem_negocio:rodizio:vapid_ausente");
  await trava.conferir();
  const { sent } = await enviarPushAQuemVeAConversa(org, conversa, pushDoCasoAtribuido(caseId), [vez.user_id]);
  return resultado("ok", `sem_negocio:rodizio:sent:${sent}`);
}

async function abrir(row: EventRow, caseId: string, trava: Trava): Promise<HandlerResult> {
  const admin = createAdminClient();
  const org = row.organization_id;

  const { data: caso, error } = await admin
    .from("agent_cases")
    .select("status, lead_id, conversation_id, opened_at, summary, context_snapshot")
    .eq("organization_id", org)
    .eq("id", caseId)
    .maybeSingle();
  if (error) return tentarDeNovo(`leitura do caso falhou: ${error.message}`);
  const c = caso as Caso | null;
  if (c?.status !== "awaiting_human") return resultado("skipped", "caso_nao_espera_pessoa");

  const negocio = await negocioDoCaso(admin, org, c);
  if (falhou(negocio)) return tentarDeNovo(negocio.erro);
  if (!negocio) return semNegocio(admin, org, caseId, c, trava);
  const dona = negocio.owner_user_id;

  // Já tem uma pessoa: não há troca de dono (nem `lead.assigned`), então o push sai daqui.
  if (dona) {
    const jaAvisada = await avisoJaEnfileirado(admin, org, negocio.id, dona, c.opened_at);
    if (falhou(jaAvisada)) return tentarDeNovo(jaAvisada.erro);
    if (jaAvisada) return resultado("skipped", "atribuido_por_este_caso");
    const ativas = await membrosAtivos(admin as unknown as AdminDoPush, org, [dona]);
    if (ativas === null) return tentarDeNovo("leitura da equipe falhou");
    if (!ativas.has(dona)) return resultado("skipped", "ja_tinha_responsavel:fora_da_equipe");
    if (!vapidPronto()) return resultado("skipped", "ja_tinha_responsavel:vapid_ausente");
    await trava.conferir();
    const { sent } = await enviarPushAoUsuario(org, dona, pushDoCasoAtribuido(caseId));
    return resultado("ok", `ja_tinha_responsavel:sent:${sent}`);
  }

  // Caso que nasceu com a pessoa da vez (passagem combinada pela equipe): o negócio vai a ela, se ainda está na equipe.
  const combinada = vezNoCaso(c.context_snapshot?.c01_atendente)?.user_id;
  const ativaCombinada = combinada ? await membrosAtivos(admin as unknown as AdminDoPush, org, [combinada]) : null;
  if (combinada && ativaCombinada === null) return tentarDeNovo("leitura da equipe falhou");
  const escolhida = combinada && ativaCombinada?.has(combinada) ? combinada : await atendenteDaVez(admin, org, caseId);
  if (falhou(escolhida)) return tentarDeNovo(escolhida.erro);
  if (!escolhida || escolhida === "ninguem_pode") return resultado("skipped", "sem_atendente");

  await trava.conferir();
  const { data: trocados, error: erroDaTroca } = await admin
    .from("crm_leads")
    .update({
      owner_user_id: escolhida,
      owner_agent_id: null,
      owner_kind: "user",
      assigned_at: new Date().toISOString(),
    })
    .eq("organization_id", org)
    .eq("id", negocio.id)
    .is("owner_user_id", null)
    .select("id").abortSignal(trava.signal);
  if (erroDaTroca) return tentarDeNovo(`atribuição falhou: ${erroDaTroca.message}`);
  if ((trocados ?? []).length === 0) return resultado("skipped", "negocio_ja_atribuido");
  return resultado("ok", "atribuido");
}

export const casoParaAtendenteHandler: EventHandler = {
  key: CASO_PARA_ATENDENTE_KEY,
  // (Junção da 1.86.0) Pula na organização parada: pode mandar push ao celular
  // da atendente (sai para fora), como o `webPushInboundHandler`.
  naOrgParada: "pula",
  events: ["ai.case_opened"],
  async handle(row): Promise<HandlerResult> {
    if (!distribuicaoLigada()) return resultado("skipped", "desligado");
    const caseId =
      (typeof row.payload.case_id === "string" ? row.payload.case_id : null) ??
      (typeof row.entity_id === "string" ? row.entity_id : null);
    if (!caseId) return resultado("skipped", "sem_caso");
    try {
      const r = await comTravaDaDistribuicao(getRequestPool(), row.organization_id, (trava) => abrir(row, caseId, trava));
      return r.ocupado ? tentarDeNovo("distribuicao_em_andamento") : r.resultado;
    } catch {
      return tentarDeNovo("trava_da_distribuicao_indisponivel");
    }
  },
};
