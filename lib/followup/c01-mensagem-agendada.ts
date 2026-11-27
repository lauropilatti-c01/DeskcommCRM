/**
 * (C01, c01.38) MENSAGEM COM HORA MARCADA, pela pessoa da equipe, dentro da conversa.
 *
 * A pessoa escolhe texto livre, modelo do canal ou versão publicada de uma sequência. O compromisso mora em `cron_jobs` (kind='at',
 * job_kind='followup_turn', `payload.source = 'c01_agendada'`), o mesmo lugar do retorno, então valem
 * as proteções que já leem retornos vivos (fluxo de silêncio e acompanhamentos não falam por cima,
 * opt-out e passagem cancelam). O id da linha é tirado da chave do formulário: clicar duas vezes
 * grava uma linha só. O mesmo id vira o id da mensagem no envio (`internalMessageId`), então repetir
 * o disparo reencontra a mesma mensagem em vez de mandar outra.
 *
 * No horário, o scheduler enfileira o `followup_turn` e `followup-turn.ts` desvia para
 * `enviarAgendadaDoJobC01` antes de qualquer IA. A conferência roda sob a trava do contato (a mesma do
 * cancelamento): agendamento vivo, mesma conversa, cliente não escreveu desde o agendamento (escreveu:
 * cancela), contato sem restrição, ninguém além da autora assumiu, autora ainda na equipe e vendo a
 * conversa e regras da janela do canal. O envio identifica a autora. Modelos preservam a prévia e a
 * conexão. A inscrição de uma sequência usa o id do agendamento e fica distinta do recibo de envio.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

import type { Queryable } from "@/lib/agent-engine/queue/queue";
import { comTravaDeEfeito } from "@/lib/agent-engine/db/trava-de-efeito";
import { estadoDaJanela } from "@/lib/channels/janela";
import { sqlNaoContatar } from "@/lib/contacts/nao-contatar";
import type pg from "pg";
import {
  escolhaAgendada,
  opcoesDaAgendada,
  resolverEscolha,
  type EscolhaAgendada,
} from "./c01-agendada-escolha";
import { canonico } from "@/lib/channels/meta/conteudo-modelo";
import { parseServiceBoundary } from "@/lib/atendimento/fronteira";

export const ORIGEM_AGENDADA = "c01_agendada";
/** Brasil sem horário de verão desde 2019: a mesma conta de `c01-retorno.ts`. */
const OFFSET_BRASILIA = "-03:00";
export const ANTECEDENCIA_MINIMA_MS = 60_000;
export const ANTECEDENCIA_MAXIMA_MS = 30 * 24 * 3_600_000;
/** A régua da fronteira do atendimento: `claimed` (assumida por pessoa) continua aberta. */
const ENCERRADOS = ["closed", "resolved", "archived"];
/** Os mesmos de `sendMessageHandler`, que devolve a mensagem existente sem reenviar só nestes. */
const ESTADOS_FINAIS_DA_MENSAGEM = ["sent", "delivered", "read", "failed"];

export const agendadaSchema = z
  .object({
    id: z.string().uuid(),
    conversation_id: z.string().uuid(),
    texto: z.string().trim().min(1).max(4096),
    escolha: escolhaAgendada.optional(),
    destino: z.string().nullable().optional(),
    somente_modelos: z.literal(true).optional(),
    criado_por_user_id: z.string().uuid(),
    criado_por_nome: z.string().max(120).nullable(),
    criado_em: z.string().datetime({ offset: true }),
    /** A última mensagem do cliente vista ao agendar: qualquer outra depois dela cancela. */
    ultima_do_lead: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();
export type Agendada = z.infer<typeof agendadaSchema>;

/** "2026-11-24" + "17:10" em Brasília → instante. Data ou hora inexistente → null. */
export function instanteDeBrasilia(data: string, hora: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !/^\d{2}:\d{2}$/.test(hora)) return null;
  const d = new Date(`${data}T${hora}:00${OFFSET_BRASILIA}`);
  if (!Number.isFinite(+d)) return null;
  // 30/02 vira 02/03 em alguns motores: volta para Brasília e confere.
  const volta = new Date(+d - 3 * 3_600_000).toISOString();
  return volta.slice(0, 10) === data && volta.slice(11, 16) === hora ? d : null;
}

/** O inverso, para a tela e o formulário de reprogramar: { data, hora } em Brasília. */
export function partesDeBrasilia(iso: string): { data: string; hora: string } {
  const s = new Date(Date.parse(iso) - 3 * 3_600_000).toISOString();
  return { data: s.slice(0, 10), hora: s.slice(11, 16) };
}

/** Mesma chave do formulário → mesmo id (UUID v4 no formato): o segundo clique não cria outro. */
export function idDoAgendamento(
  org: string,
  conversa: string,
  autor: string,
  chave: string,
): string {
  const h = createHash("sha256")
    .update(`c01:agendada:${org}:${conversa}:${autor}:${chave}`)
    .digest("hex")
    .split("");
  h[12] = "4";
  h[16] = "89ab"[parseInt(h[16]!, 16) & 3]!;
  const x = h.join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export type RecusaDoHorario =
  "horario_invalido" | "cedo_demais" | "longe_demais" | "depois_da_janela";

/** O horário serve? `janelaAte`: até quando o canal aceita texto livre (null: sem restrição). */
export function conferirHorario(
  para: Date | null,
  agora: Date,
  janelaAte: Date | null | undefined,
): RecusaDoHorario | null {
  if (!para) return "horario_invalido";
  if (+para < +agora + ANTECEDENCIA_MINIMA_MS) return "cedo_demais";
  if (+para > +agora + ANTECEDENCIA_MAXIMA_MS) return "longe_demais";
  if (janelaAte !== undefined && (janelaAte === null || +para >= +janelaAte))
    return "depois_da_janela";
  return null;
}

/** Até quando a janela de 24 h aceita texto livre. `undefined`: o canal não tem janela; `null`: já fechada. */
export function fimDaJanela(
  provider: string | null,
  ultimaDoLead: string | null,
  agora: Date,
): Date | null | undefined {
  const j = estadoDaJanela(provider, ultimaDoLead, agora);
  if (j.tipo === "sem_restricao") return undefined;
  return j.tipo === "aberta" ? new Date(+agora + j.restanteMs) : null;
}

// ---------------------------------------------------------------------------
// Situação de uma linha, para a tela
// ---------------------------------------------------------------------------

export type Situacao =
  | "sequencia_iniciada"
  | "agendada"
  | "cliente_respondeu"
  | "cancelada"
  | "enviada"
  | "nao_enviada"
  | "em_envio"
  | "sem_confirmacao";

export interface LinhaDaAgendada {
  id: string;
  next_run_at: Date | string;
  enabled: boolean;
  cancelled_at: Date | string | null;
  cancel_reason: string | null;
  last_error: string | null;
  agendada: unknown;
  msg_status: string | null;
  msg_sent_at: Date | string | null;
}

export function situacaoDaAgendada(
  l: LinhaDaAgendada,
  ultimaDoLeadAgora: Date | string | null,
  agora: Date,
): { situacao: Situacao; motivo: string | null } {
  if (l.cancelled_at) return { situacao: "cancelada", motivo: l.cancel_reason };
  if (l.last_error?.startsWith("sequencia_iniciada:"))
    return { situacao: "sequencia_iniciada", motivo: null };
  if (l.msg_status && ["sent", "delivered", "read"].includes(l.msg_status))
    return { situacao: "enviada", motivo: l.msg_status };
  if (l.msg_status === "failed") return { situacao: "nao_enviada", motivo: "envio_recusado" };
  if (l.last_error === "org_nao_operante")
    return { situacao: "nao_enviada", motivo: "org_suspended" };
  if (l.last_error === "nao_enviado:entrega_indeterminada")
    return { situacao: "sem_confirmacao", motivo: "entrega_indeterminada" };
  if (l.last_error?.startsWith("nao_enviado:"))
    return { situacao: "nao_enviada", motivo: l.last_error.slice("nao_enviado:".length) };
  // Sem desfecho gravado e o cliente escreveu: não vai sair (o envio confere de novo e cancela).
  const a = agendadaSchema.safeParse(l.agendada).data;
  if (a && respondeuDepois(ultimaDoLeadAgora, a.ultima_do_lead))
    return { situacao: "cliente_respondeu", motivo: "lead_respondeu" };
  if (l.enabled) return { situacao: "agendada", motivo: null };
  // Disparou e ainda não há desfecho: alguns minutos é a fila; depois disso, ninguém confirmou o envio.
  if (+agora - +new Date(l.next_run_at) < 15 * 60_000)
    return { situacao: "em_envio", motivo: null };
  return { situacao: "sem_confirmacao", motivo: null };
}

/** O cliente escreveu depois do que estava na tela ao agendar? (milissegundos dos dois lados, lidos pelo pg) */
export function respondeuDepois(
  ultimaAgora: Date | string | null,
  ultimaNoAgendamento: string | null,
): boolean {
  if (!ultimaAgora) return false;
  return ultimaNoAgendamento === null || +new Date(ultimaAgora) > Date.parse(ultimaNoAgendamento);
}

// ---------------------------------------------------------------------------
// Agendar, cancelar, listar (rota da Inbox, pg pela trava do contato)
// ---------------------------------------------------------------------------

export type ResultadoDoAgendamento =
  | { ok: true; id: string; para: string; ja_estava: boolean }
  | {
      ok: false;
      codigo:
        | "conversa_indisponivel"
        | "destino_mudou"
        | "escolha_indisponivel"
        | "contato_restrito"
        | "nao_contatar"
        | "ja_existe"
        | "outro_retorno"
        | "substituida_mudou"
        | "chave_ja_usada"
        | "ocupado"
        | RecusaDoHorario;
      quando?: string;
    };

interface ConversaParaAgendar {
  id: string;
  contact_id: string;
  destino?: string | null;
  status: string;
  last_inbound_at: Date | string | null;
  provider: string | null;
  is_blocked: boolean;
  is_anonymized: boolean;
  is_merged_into: string | null;
  is_personal: boolean;
  /** (C01, -c01.39) Etiqueta "não chamar": a hora marcada conta como envio automático. */
  nao_contatar: boolean;
  boundary: Record<string, unknown> | null;
}

async function lerConversa(
  db: Queryable,
  org: string,
  conversa: string,
): Promise<ConversaParaAgendar | null> {
  const { rows } = await db.query(
    `/* c01:agendada:conversa */ select cv.id, cv.contact_id, c.phone_number as destino, cv.status, cv.last_inbound_at, cs.provider,
       c.is_blocked, c.is_anonymized, c.is_merged_into, coalesce(c.is_personal, false) as is_personal,
       ${sqlNaoContatar("c")} as nao_contatar,
       public.fn_service_boundary(cv.organization_id, cv.id) as boundary
     from conversations cv
     join contacts c on c.organization_id = cv.organization_id and c.id = cv.contact_id
     left join channel_sessions cs on cs.organization_id = cv.organization_id and cs.id = cv.channel_session_id
     where cv.organization_id = $1 and cv.id = $2`,
    [org, conversa],
  );
  return (rows[0] as ConversaParaAgendar | undefined) ?? null;
}

const iso = (v: Date | string | null) => (v ? new Date(v).toISOString() : null);

/**
 * Grava (ou troca, com `substituirId`) a mensagem agendada desta conversa. Um agendamento vivo por
 * contato, como o retorno: outro retorno vivo (da Marina, da equipe pelo Claude) recusa; o nosso só
 * se troca pelo id visto na tela. Tudo sob a trava do contato, antes de qualquer escrita.
 */
export async function agendarMensagemC01(
  pool: pg.Pool,
  input: {
    organizationId: string;
    conversationId: string;
    autor: { id: string; nome: string | null };
    texto?: string;
    escolha?: EscolhaAgendada;
    destinoConfirmado?: string;
    para: Date | null;
    chave: string;
    substituirId?: string | null;
    agora: Date;
  },
): Promise<ResultadoDoAgendamento> {
  const cv0 = await lerConversa(pool, input.organizationId, input.conversationId);
  if (!cv0) return { ok: false, codigo: "conversa_indisponivel" };
  const r = await comTravaDeEfeito(
    pool,
    `callback:${input.organizationId}:${cv0.contact_id}`,
    async (trava) => {
      const cv = await lerConversa(trava.db, input.organizationId, input.conversationId);
      if (!cv || cv.contact_id !== cv0.contact_id || ENCERRADOS.includes(cv.status) || !cv.boundary)
        return { ok: false, codigo: "conversa_indisponivel" } as const;
      if (cv.is_blocked || cv.is_anonymized || cv.is_merged_into || cv.is_personal)
        return { ok: false, codigo: "contato_restrito" } as const;
      if (cv.nao_contatar) return { ok: false, codigo: "nao_contatar" } as const;
      if (input.escolha && (!cv.destino || input.destinoConfirmado !== cv.destino))
        return { ok: false, codigo: "destino_mudou" } as const;
      const selecionada =
        input.escolha &&
        resolverEscolha(
          await opcoesDaAgendada(trava.db, input.organizationId, cv.id, input.autor.id),
          input.escolha,
        );
      if (input.escolha && (!selecionada || !cv.destino))
        return { ok: false, codigo: "escolha_indisponivel" } as const;
      const somenteModelos =
        selecionada?.tipo === "sequencia" && selecionada.sequencia.somente_modelos;
      const recusa = conferirHorario(
        input.para,
        input.agora,
        input.escolha?.tipo === "modelo" || somenteModelos
          ? undefined
          : fimDaJanela(cv.provider, iso(cv.last_inbound_at), input.agora),
      );
      if (recusa) return { ok: false, codigo: recusa } as const;
      const id = idDoAgendamento(input.organizationId, cv.id, input.autor.id, input.chave);
      const { rows: vivos } = await trava.db.query(
        `/* c01:agendada:vivos */ select id, next_run_at, payload->>'source' as source,
         payload->'c01_agendada'->>'conversation_id' as conversa, payload->'c01_agendada'->'escolha' as escolha
       from cron_jobs where organization_id = $1 and contact_id = $2 and kind = 'at' and job_kind = 'followup_turn'
         and enabled and cancelled_at is null and not (payload ? 'followup_enrollment_id')
       order by next_run_at limit 5`,
        [input.organizationId, cv.contact_id],
      );
      const vivo = vivos[0] as
        | {
            id: string;
            next_run_at: Date;
            source: string | null;
            conversa: string | null;
            escolha?: EscolhaAgendada;
          }
        | undefined;
      if (vivo?.id === id) {
        if (
          (input.escolha || vivo.escolha) &&
          (canonico(input.escolha) !== canonico(vivo.escolha) ||
            +new Date(vivo.next_run_at) !== +input.para!)
        )
          return { ok: false, codigo: "chave_ja_usada" } as const;
        return {
          ok: true,
          id,
          para: new Date(vivo.next_run_at).toISOString(),
          ja_estava: true,
        } as const;
      }
      const quando = vivo ? new Date(vivo.next_run_at).toISOString() : undefined;
      if (vivo && (vivo.source !== ORIGEM_AGENDADA || vivo.conversa !== cv.id))
        return { ok: false, codigo: "outro_retorno", quando } as const;
      if (vivo && vivo.id !== input.substituirId)
        return { ok: false, codigo: "ja_existe", quando } as const;
      if (!vivo && input.substituirId) return { ok: false, codigo: "substituida_mudou" } as const;
      const agendada: Agendada = agendadaSchema.parse({
        id,
        conversation_id: cv.id,
        texto: selecionada?.texto ?? input.texto,
        ...(somenteModelos ? { somente_modelos: true } : {}),
        ...(input.escolha ? { escolha: input.escolha, destino: cv.destino } : {}),
        criado_por_user_id: input.autor.id,
        criado_por_nome: input.autor.nome?.slice(0, 120) ?? null,
        criado_em: input.agora.toISOString(),
        ultima_do_lead: iso(cv.last_inbound_at),
      });
      await trava.conferir();
      // A substituição é uma única transação. Um conflito de chave ou uma falha deixa o agendamento anterior intacto.
      await trava.db.query("begin");
      try {
        if (
          vivo &&
          !(await cancelarLinha(
            trava.db,
            input.organizationId,
            cv.contact_id,
            vivo.id,
            "reprogramada",
          ))
        ) {
          await trava.db.query("rollback");
          return { ok: false, codigo: "substituida_mudou" } as const;
        }
        const { rows } = await trava.db.query(
          `/* c01:agendada:inserir */ insert into cron_jobs
         (id, organization_id, contact_id, kind, tz, job_kind, payload, next_run_at, max_attempts)
       values ($1, $2, $3, 'at', 'America/Sao_Paulo', 'followup_turn', $4, $5, 5)
       on conflict (id) do nothing returning id, next_run_at`,
          [
            id,
            input.organizationId,
            cv.contact_id,
            {
              source: ORIGEM_AGENDADA,
              reason: "Mensagem agendada pela equipe",
              promised_at: input.para!.toISOString(),
              conversation_id: cv.id,
              service_boundary: cv.boundary,
              c01_agendada: agendada,
            },
            input.para,
          ],
        );
        // A mesma chave já gravada (e cancelada ou disparada): não renasce.
        if (!rows[0]) {
          await trava.db.query("rollback");
          return { ok: false, codigo: "chave_ja_usada" } as const;
        }
        await trava.db.query("commit");
        return {
          ok: true,
          id,
          para: new Date(rows[0].next_run_at).toISOString(),
          ja_estava: false,
        } as const;
      } catch (err) {
        await trava.db.query("rollback");
        throw err;
      }
    },
  );
  return r.ocupado ? { ok: false, codigo: "ocupado" } : r.resultado;
}

/** Cancela a linha ainda sem desfecho (viva, ou disparada e ainda não enviada). */
async function cancelarLinha(
  db: Queryable,
  org: string,
  contact: string,
  id: string,
  motivo: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `/* c01:agendada:cancelar */ update cron_jobs set enabled = false, cancelled_at = now(), cancel_reason = $4, updated_at = now()
      where organization_id = $1 and contact_id = $2 and id = $3 and kind = 'at' and job_kind = 'followup_turn'
        and payload->>'source' = '${ORIGEM_AGENDADA}' and cancelled_at is null and (enabled or last_error is null)`,
    [org, contact, id, motivo],
  );
  return (rowCount ?? 0) > 0;
}

export async function cancelarMensagemC01(
  pool: pg.Pool,
  input: { organizationId: string; conversationId: string; id: string },
): Promise<"cancelada" | "ja_encerrada" | "nao_encontrada" | "ocupado"> {
  const cv = await lerConversa(pool, input.organizationId, input.conversationId);
  if (!cv) return "nao_encontrada";
  const r = await comTravaDeEfeito(
    pool,
    `callback:${input.organizationId}:${cv.contact_id}`,
    async (trava) => {
      const { rows } = await trava.db.query(
        `/* c01:agendada:uma */ select id from cron_jobs where organization_id = $1 and contact_id = $2 and id = $3
         and payload->>'source' = '${ORIGEM_AGENDADA}' and payload->'c01_agendada'->>'conversation_id' = $4`,
        [input.organizationId, cv.contact_id, input.id, cv.id],
      );
      if (!rows[0]) return "nao_encontrada" as const;
      await trava.conferir();
      return (await cancelarLinha(
        trava.db,
        input.organizationId,
        cv.contact_id,
        input.id,
        "cancelada_pela_equipe",
      ))
        ? ("cancelada" as const)
        : ("ja_encerrada" as const);
    },
  );
  return r.ocupado ? "ocupado" : r.resultado;
}

/**
 * (N6b) O cliente escreveu: a agendada sai da frente já, e não só no horário dela (até lá ela
 * segurava os fluxos e a vaga de retorno do contato). Chamado pela entrada (`reactivity.handler.ts`);
 * a mesma regra do envio: mensagem do cliente depois da que estava na tela ao agendar, em
 * milissegundos como o JS grava. Linha cujo envio já começou não se toca. Trava ocupada: o envio decide.
 */
export async function cancelarAgendadasPorRespostaC01(
  pool: pg.Pool,
  org: string,
  contact: string,
): Promise<number> {
  const r = await comTravaDeEfeito(pool, `callback:${org}:${contact}`, async (trava) => {
    const { rowCount } = await trava.db.query(
      `/* c01:agendada:cliente-respondeu */ update cron_jobs j
          set enabled = false, cancelled_at = now(), cancel_reason = 'lead_respondeu', updated_at = now()
         from conversations cv
        where j.organization_id = $1 and j.contact_id = $2 and j.kind = 'at' and j.job_kind = 'followup_turn'
          and j.payload->>'source' = '${ORIGEM_AGENDADA}' and j.cancelled_at is null and (j.enabled or j.last_error is null)
          and cv.organization_id = j.organization_id and cv.contact_id = j.contact_id
          and cv.id::text = j.payload->'c01_agendada'->>'conversation_id' and cv.last_inbound_at is not null
          and (j.payload->'c01_agendada'->>'ultima_do_lead' is null
               or date_trunc('milliseconds', cv.last_inbound_at) > (j.payload->'c01_agendada'->>'ultima_do_lead')::timestamptz)
          and not exists (select 1 from messages m where m.organization_id = j.organization_id and m.id = j.id)`,
      [org, contact],
    );
    return rowCount ?? 0;
  });
  return r.ocupado ? 0 : r.resultado;
}

export interface ItemDaLista {
  id: string;
  para: string;
  texto: string;
  escolha?: EscolhaAgendada;
  criado_por_nome: string | null;
  situacao: Situacao;
  motivo: string | null;
  enviada_em: string | null;
}

export async function listarMensagensC01(
  db: Queryable,
  input: { organizationId: string; conversationId: string; agora: Date },
): Promise<{
  itens: ItemDaLista[];
  destino: { nome: string | null; telefone: string | null };
} | null> {
  const { rows: cvs } = await db.query(
    `/* c01:agendada:destino */ select cv.contact_id, cv.last_inbound_at, c.name, c.phone_number
       from conversations cv join contacts c on c.organization_id = cv.organization_id and c.id = cv.contact_id
      where cv.organization_id = $1 and cv.id = $2`,
    [input.organizationId, input.conversationId],
  );
  const cv = cvs[0] as
    | {
        contact_id: string;
        last_inbound_at: Date | null;
        name: string | null;
        phone_number: string | null;
      }
    | undefined;
  if (!cv) return null;
  const { rows } = await db.query(
    `/* c01:agendada:lista */ select j.id, j.next_run_at, j.enabled, j.cancelled_at, j.cancel_reason, j.last_error,
       j.payload->'c01_agendada' as agendada, m.status as msg_status, m.sent_at as msg_sent_at
     from cron_jobs j
     left join messages m on m.organization_id = j.organization_id and m.id = j.id and m.conversation_id = $3
     where j.organization_id = $1 and j.contact_id = $2 and j.kind = 'at' and j.job_kind = 'followup_turn'
       and j.payload->>'source' = '${ORIGEM_AGENDADA}' and j.payload->'c01_agendada'->>'conversation_id' = $4
     order by j.next_run_at desc limit 20`,
    [input.organizationId, cv.contact_id, input.conversationId, input.conversationId],
  );
  const itens = (rows as LinhaDaAgendada[]).flatMap((l) => {
    const a = agendadaSchema.safeParse(l.agendada).data;
    if (!a) return [];
    const s = situacaoDaAgendada(l, cv.last_inbound_at, input.agora);
    return [
      {
        id: l.id,
        para: new Date(l.next_run_at).toISOString(),
        texto: a.texto,
        ...(a.escolha ? { escolha: a.escolha } : {}),
        criado_por_nome: a.criado_por_nome,
        ...s,
        enviada_em: iso(l.msg_sent_at),
      },
    ];
  });
  return { itens, destino: { nome: cv.name, telefone: cv.phone_number } };
}

// ---------------------------------------------------------------------------
// No horário: a conferência e o envio (worker, dentro do followup_turn)
// ---------------------------------------------------------------------------

export interface RetratoNoEnvio {
  cancelled_at: Date | string | null;
  last_error: string | null;
  agendada: unknown;
  conversa_id: string | null;
  destino?: string | null;
  status: string | null;
  assigned_to_user_id: string | null;
  last_inbound_at: Date | string | null;
  provider: string | null;
  is_blocked: boolean | null;
  is_anonymized: boolean | null;
  is_merged_into: string | null;
  is_personal: boolean | null;
  /** (C01, -c01.39) A etiqueta entrou depois de agendar: não sai. */
  nao_contatar: boolean | null;
  autor_papel: string | null;
  autor_ativo: boolean | null;
  modo: string | null;
  recibo_sequencia?: "confirmado" | "indeterminado" | null;
  /** A mensagem com o mesmo id, se o envio já começou numa tentativa anterior. */
  msg_status: string | null;
}

export type DecisaoNoEnvio =
  | { tipo: "enviar"; agendada: Agendada }
  | { tipo: "sequencia_iniciada" }
  | { tipo: "cancelar"; motivo: "lead_respondeu" }
  | { tipo: "nao_enviar"; motivo: string }
  /** Já cancelada ou já com desfecho: nada a fazer, nada a registrar. */
  | { tipo: "nada" };

/** Pura. A ordem importa: o cliente que escreveu cancela antes de qualquer outro motivo. */
export function decidirNoEnvio(
  r: RetratoNoEnvio | null,
  jobAgendadaId: string,
  agora: Date,
): DecisaoNoEnvio {
  if (!r) return { tipo: "nada" };
  if (
    r.cancelled_at ||
    r.last_error?.startsWith("sequencia_iniciada:") ||
    r.last_error?.startsWith("enviado:") ||
    r.last_error?.startsWith("nao_enviado:")
  )
    return { tipo: "nada" };
  // Uma tentativa anterior caiu depois de gravar a mensagem: o envio retransmitiria com o mesmo id.
  if (r.msg_status && !ESTADOS_FINAIS_DA_MENSAGEM.includes(r.msg_status))
    return { tipo: "nao_enviar", motivo: "entrega_indeterminada" };
  const a = agendadaSchema.safeParse(r.agendada).data;
  if (!a || a.id !== jobAgendadaId) return { tipo: "nao_enviar", motivo: "pedido_invalido" };
  if (a.escolha?.tipo === "sequencia" && r.recibo_sequencia) {
    return r.recibo_sequencia === "confirmado"
      ? { tipo: "sequencia_iniciada" }
      : { tipo: "nao_enviar", motivo: "entrega_indeterminada" };
  }
  if (!r.conversa_id || r.conversa_id !== a.conversation_id)
    return { tipo: "nao_enviar", motivo: "conversa_indisponivel" };
  if (a.escolha && (!a.destino || a.destino !== r.destino))
    return { tipo: "nao_enviar", motivo: "destino_mudou" };
  if (respondeuDepois(r.last_inbound_at, a.ultima_do_lead))
    return { tipo: "cancelar", motivo: "lead_respondeu" };
  if (!r.status || ENCERRADOS.includes(r.status))
    return { tipo: "nao_enviar", motivo: "conversa_encerrada" };
  if (r.is_blocked || r.is_anonymized || r.is_merged_into || r.is_personal)
    return { tipo: "nao_enviar", motivo: "contato_restrito" };
  if (r.nao_contatar) return { tipo: "nao_enviar", motivo: "nao_contatar" };
  // Assumida pela própria autora: envia. Por outra pessoa: não, nem se a autora for gestora.
  if (r.assigned_to_user_id && r.assigned_to_user_id !== a.criado_por_user_id)
    return { tipo: "nao_enviar", motivo: "outra_pessoa_assumiu" };
  // A régua de `fn_can_view_conversation` (e de `veAConversa`, que puxa o distribuidor inteiro): gestor vê tudo.
  const papel = String(r.autor_papel ?? "");
  const modo = r.modo ?? "own_and_unassigned";
  const ve =
    ["manager", "admin"].includes(papel) ||
    (papel === "agent" &&
      (r.assigned_to_user_id === a.criado_por_user_id ||
        modo === "all" ||
        (modo === "own_and_unassigned" && !r.assigned_to_user_id)));
  if (!r.autor_ativo || !ve) return { tipo: "nao_enviar", motivo: "sem_acesso" };
  if (
    a.escolha?.tipo !== "modelo" &&
    !(a.escolha?.tipo === "sequencia" && a.somente_modelos) &&
    estadoDaJanela(r.provider, iso(r.last_inbound_at), agora).tipo === "fechada"
  )
    return { tipo: "nao_enviar", motivo: "janela_fechada" };
  return { tipo: "enviar", agendada: a };
}

export async function lerRetratoNoEnvio(
  db: Queryable,
  org: string,
  contact: string,
  id: string,
): Promise<RetratoNoEnvio | null> {
  const { rows } = await db.query(
    `/* c01:agendada:no-envio */ select j.cancelled_at, j.last_error, j.payload->'c01_agendada' as agendada,
       cv.id as conversa_id, c.phone_number as destino, cv.status, cv.assigned_to_user_id, cv.last_inbound_at, cs.provider,
       c.is_blocked, c.is_anonymized, c.is_merged_into, coalesce(c.is_personal, false) as is_personal,
       ${sqlNaoContatar("c")} as nao_contatar,
       u.role as autor_papel, (u.user_id is not null) as autor_ativo, o.settings->>'visibility_mode' as modo,
       m.status as msg_status,
       case when e.id is null then null
         when fv.graph->'settings'->'c01_acompanhamento'->>'kind' is null or
           cv.metadata->('c01_' || (fv.graph->'settings'->'c01_acompanhamento'->>'kind'))->>'enrollment_id'=e.id::text
         then 'confirmado' else 'indeterminado' end as recibo_sequencia
     from cron_jobs j
     join organizations o on o.id = j.organization_id
     left join messages m on m.organization_id = j.organization_id and m.id = j.id
     left join conversations cv on cv.organization_id = j.organization_id and cv.contact_id = j.contact_id
       and cv.id::text = j.payload->'c01_agendada'->>'conversation_id'
     left join followup_enrollments e on e.id=j.id and e.organization_id=j.organization_id and e.contact_id=j.contact_id
       and e.conversation_id=cv.id and e.pointer_id::text=j.payload->'c01_agendada'->'escolha'->>'pointer_id'
       and e.version_id::text=j.payload->'c01_agendada'->'escolha'->>'version_id'
     left join followup_flow_versions fv on fv.id=e.version_id and fv.organization_id=e.organization_id
     left join contacts c on c.organization_id = cv.organization_id and c.id = cv.contact_id
     left join channel_sessions cs on cs.organization_id = cv.organization_id and cs.id = cv.channel_session_id
     left join lateral (select uo.user_id, uo.role from user_organizations uo
        where uo.organization_id = j.organization_id and uo.user_id::text = j.payload->'c01_agendada'->>'criado_por_user_id'
          and uo.revoked_at is null limit 1) u on true
     where j.organization_id = $1 and j.contact_id = $2 and j.id = $3 and j.kind = 'at' and j.job_kind = 'followup_turn'
       and j.payload->>'source' = '${ORIGEM_AGENDADA}'`,
    [org, contact, id],
  );
  return (rows[0] as RetratoNoEnvio | undefined) ?? null;
}

async function registrar(
  db: Queryable,
  org: string,
  contact: string,
  id: string,
  resultado: string,
): Promise<void> {
  await db.query(
    `/* c01:agendada:resultado */ update cron_jobs set enabled = false, last_error = $4, updated_at = now()
      where organization_id = $1 and contact_id = $2 and id = $3 and kind = 'at' and job_kind = 'followup_turn'
        and cancelled_at is null`,
    [org, contact, id, resultado],
  );
}

export type EnviarAgendada = (input: {
  organizationId: string;
  conversationId: string;
  autorId: string;
  id: string;
  texto: string;
  escolha?: EscolhaAgendada;
  conferirAntesDeEnviar?: () => Promise<void>;
}) => Promise<{ status: string; sent_at: string | null }>;

/** Erro de negócio do envio (o código vai ao registro, nunca o texto): o resto sobe e a fila tenta de novo. */
export class RecusaDoEnvioAgendado extends Error {}

export type DesfechoDoEnvio =
  "sequencia_iniciada" | "enviado" | "nao_enviado" | "cancelado" | "nada";

/**
 * O disparo, sob a trava do contato. Trava ocupada (cancelamento ou compra no mesmo instante) sobe como
 * erro: a fila tenta de novo e a conferência roda inteira outra vez.
 */
export async function executarAgendadaC01(
  pool: pg.Pool,
  job: { organization_id: string; contact_id: string; payload: Record<string, unknown> },
  deps: {
    agora: () => Date;
    enviar: EnviarAgendada;
    iniciarSequencia?: (
      db: Queryable,
      agendada: Agendada,
      sequencia: NonNullable<ReturnType<typeof resolverEscolha>> & { tipo: "sequencia" },
    ) => Promise<void>;
    /** Código de negócio do erro (vai ao registro e encerra) ou null (sobe e a fila tenta de novo). */
    recusa?: (err: unknown) => string | null;
    /** O atendimento mudou no meio: registra e sobe, para o worker descartar o turno. */
    atendimentoMudou?: (err: unknown) => boolean;
  },
): Promise<DesfechoDoEnvio> {
  const org = job.organization_id;
  const contact = job.contact_id;
  const id = (job.payload.c01_agendada as { id?: unknown } | null)?.id;
  if (typeof id !== "string") return "nada";
  const r = await comTravaDeEfeito(
    pool,
    `callback:${org}:${contact}`,
    async (trava): Promise<DesfechoDoEnvio> => {
      const decisao = decidirNoEnvio(
        await lerRetratoNoEnvio(trava.db, org, contact, id),
        id,
        deps.agora(),
      );
      if (decisao.tipo === "nada") return "nada";
      if (decisao.tipo === "sequencia_iniciada") {
        await registrar(trava.db, org, contact, id, `sequencia_iniciada:${id}`);
        return "sequencia_iniciada";
      }
      if (decisao.tipo === "cancelar") {
        await cancelarLinha(trava.db, org, contact, id, decisao.motivo);
        return "cancelado";
      }
      if (decisao.tipo === "nao_enviar") {
        await registrar(trava.db, org, contact, id, `nao_enviado:${decisao.motivo}`);
        return "nao_enviado";
      }
      await trava.conferir();
      let msg: { status: string; sent_at: string | null };
      try {
        const a = decisao.agendada;
        const verificarEscolha = async () => {
          if (!a.escolha) return null;
          const selecionada = resolverEscolha(
            await opcoesDaAgendada(trava.db, org, a.conversation_id, a.criado_por_user_id),
            a.escolha,
          );
          if (!selecionada || selecionada.texto !== a.texto)
            throw new RecusaDoEnvioAgendado("escolha_indisponivel");
          return selecionada;
        };
        const escolha = await verificarEscolha();
        const conferirAntesDeEnviar = async () => {
          await trava.conferir();
          const atual = await lerRetratoNoEnvio(trava.db, org, contact, id);
          // O emissor já reservou a própria mensagem como "sending" nesta tentativa.
          const d = decidirNoEnvio(atual && { ...atual, msg_status: null }, id, deps.agora());
          if (d.tipo !== "enviar")
            throw new RecusaDoEnvioAgendado("motivo" in d ? d.motivo : "pedido_encerrado");
          await verificarEscolha();
        };
        if (escolha?.tipo === "sequencia") {
          if (!deps.iniciarSequencia) throw new Error("iniciador_de_sequencia_ausente");
          await conferirAntesDeEnviar();
          await deps.iniciarSequencia(trava.db, a, escolha);
          await registrar(trava.db, org, contact, id, `sequencia_iniciada:${id}`);
          return "sequencia_iniciada";
        }
        msg = await deps.enviar({
          organizationId: org,
          conversationId: decisao.agendada.conversation_id,
          autorId: decisao.agendada.criado_por_user_id,
          id,
          texto: decisao.agendada.texto,
          ...(a.escolha ? { escolha: a.escolha, conferirAntesDeEnviar } : {}),
        });
      } catch (err) {
        if (deps.atendimentoMudou?.(err)) {
          await registrar(trava.db, org, contact, id, "nao_enviado:atendimento_mudou");
          throw err;
        }
        const codigo =
          err instanceof RecusaDoEnvioAgendado ? err.message : (deps.recusa?.(err) ?? null);
        if (codigo === null) throw err;
        await registrar(trava.db, org, contact, id, `nao_enviado:${codigo}`);
        return "nao_enviado";
      }
      if (msg.status === "failed") {
        await registrar(trava.db, org, contact, id, "nao_enviado:envio_recusado");
        return "nao_enviado";
      }
      if (
        decisao.agendada.escolha?.tipo === "modelo" &&
        !["sent", "delivered", "read"].includes(msg.status)
      ) {
        await registrar(trava.db, org, contact, id, "nao_enviado:entrega_indeterminada");
        return "nao_enviado";
      }
      // `queued`: entregue ao canal; a tela lê o status real na própria mensagem (mesmo id).
      await registrar(
        trava.db,
        org,
        contact,
        id,
        `enviado:${msg.sent_at ?? deps.agora().toISOString()}`,
      );
      return "enviado";
    },
  );
  if (r.ocupado) throw new Error("c01_agendada_trava_ocupada");
  return r.resultado;
}

/** O que `followup-turn.ts` chama: o envio é o humano, com a autora como ator (não devolve à IA). */
export async function enviarAgendadaDoJobC01(
  pool: pg.Pool,
  job: { organization_id: string; contact_id: string; payload: Record<string, unknown> },
  clock?: () => Date,
): Promise<DesfechoDoEnvio> {
  const [
    { sendMessageHandler },
    { createAdminClient },
    { ApiError },
    { StaleServiceBoundaryError },
  ] = await Promise.all([
    import("@/app/api/v1/messages/_handler"),
    import("@/lib/supabase/admin"),
    import("@/lib/api/types"),
    import("@/lib/atendimento/fronteira"),
  ]);
  return executarAgendadaC01(pool, job, {
    agora: clock ?? (() => new Date()),
    atendimentoMudou: (err) => err instanceof StaleServiceBoundaryError,
    recusa: (err) => (err instanceof ApiError && err.status < 500 ? err.code : null),
    iniciarSequencia: async (db, a, { sequencia }) => {
      const admin = createAdminClient();
      const org = job.organization_id;
      const boundary = parseServiceBoundary(job.payload.service_boundary);
      if (
        !boundary ||
        boundary.conversation_id !== a.conversation_id ||
        boundary.organization_id !== org ||
        boundary.contact_id !== job.contact_id
      )
        throw new RecusaDoEnvioAgendado("atendimento_mudou");
      if (sequencia.tipo) {
        const { ligarC01CP } = await import("./c01-controle-pagamento-runtime");
        const r = await ligarC01CP(
          { db, admin },
          {
            organizationId: org,
            conversationId: a.conversation_id,
            userId: a.criado_por_user_id,
            tipo: sequencia.tipo,
            requestId: a.id,
            now: clock?.() ?? new Date(),
            scheduled: {
              pointerId: sequencia.pointer_id,
              versionId: sequencia.version_id,
              enrollmentId: a.id,
              boundary,
            },
          },
        );
        if (!r.ok) {
          if (r.status >= 500) throw new Error(r.code);
          throw new RecusaDoEnvioAgendado(r.code);
        }
        return;
      }
      const { enrollFollowupFlow } = await import("./enroll");
      const r = await enrollFollowupFlow(admin, {
        organizationId: org,
        contactId: job.contact_id,
        pointerId: sequencia.pointer_id,
        actorUserId: a.criado_por_user_id,
        requestId: a.id,
        resolveServiceBoundary: async () => boundary,
        scheduled: { versionId: sequencia.version_id, enrollmentId: a.id },
      });
      if (!r.ok) {
        if (r.status >= 500) throw new Error(r.code);
        throw new RecusaDoEnvioAgendado(r.code);
      }
    },
    enviar: async ({
      organizationId,
      conversationId,
      autorId,
      id,
      texto,
      escolha,
      conferirAntesDeEnviar,
    }) => {
      const chave = `c01_agendada:${id}`;
      const m = await sendMessageHandler(
        createAdminClient(),
        {
          organization_id: organizationId,
          actor: { type: "user", id: autorId },
          internalMessageId: id,
          requestId: chave,
          c01EnvioAutomatico: true,
          serviceBoundary: parseServiceBoundary(job.payload.service_boundary),
          ...(escolha ? { immediateOnly: true, beforeExternalSend: conferirAntesDeEnviar } : {}),
        },
        {
          conversation_id: conversationId,
          ...(escolha?.tipo === "modelo"
            ? {
                type: "template" as const,
                template_name: escolha.nome,
                template_language: escolha.idioma,
                template_values: escolha.valores,
              }
            : { type: "text" as const }),
          body: texto,
          metadata: {
            source: "c01_mensagem_agendada",
            c01_agendada_id: id,
            idempotency_key: chave,
          },
        },
      );
      return { status: String(m.status), sent_at: m.sent_at ?? null };
    },
  });
}
