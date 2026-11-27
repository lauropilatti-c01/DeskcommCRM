import { escolhaAgendada, opcoesDaAgendada } from "@/lib/followup/c01-agendada-escolha";
import { requireSupportWrite } from "@/lib/impersonate/support";
/**
 * (C01, c01.38) Mensagem com hora marcada, no painel Acompanhamento da conversa.
 *   GET    — o que está programado nesta conversa (e o histórico curto), com o destino;
 *   POST   — agenda ou, com `substituir_id`, reprograma: texto literal, data e hora de Brasília;
 *   DELETE — `?agendamento=<id>` cancela o que ainda não saiu.
 * O acesso à conversa é o da sessão (RLS de `conversations`); a regra mora em
 * `lib/followup/c01-mensagem-agendada.ts`, que confere tudo de novo na hora do envio.
 */
import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import {
  agendarMensagemC01,
  cancelarMensagemC01,
  instanteDeBrasilia,
  listarMensagensC01,
  type ResultadoDoAgendamento,
} from "@/lib/followup/c01-mensagem-agendada";
import { createClient } from "@/lib/supabase/server";
import { traduzir } from "@/lib/i18n/dicionario";

export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ id: string }>;
}

const corpoSchema = z
  .object({
    texto: z.string().trim().min(1).max(4096).optional(),
    escolha: escolhaAgendada.optional(),
    destino_confirmado: z.string().min(1).max(80).optional(),
    data: z.string(),
    hora: z.string(),
    chave: z.string().uuid(),
    substituir_id: z.string().uuid().nullish(),
  })
  .refine((v) => !!v.escolha || !!v.texto);

type Recusa = Extract<ResultadoDoAgendamento, { ok: false }>["codigo"];
/** Só os 422 são do formulário; o resto é 409 (o estado mudou ou outro retorno ocupa o contato). */
const DO_FORMULARIO: Recusa[] = [
  "horario_invalido",
  "cedo_demais",
  "longe_demais",
  "depois_da_janela",
];
const RECUSAS: Record<Recusa, string> = {
  destino_mudou: "O telefone de destino mudou. Atualize a conversa e confira antes de agendar.",
  escolha_indisponivel:
    "O modelo ou a sequência mudou ou está indisponível. Confira a prévia de novo.",
  conversa_indisponivel: "Esta conversa não está aberta. Nada foi agendado.",
  contato_restrito: "Este contato não pode receber mensagens. Nada foi agendado.",
  nao_contatar: "Este contato está marcado como não chamar. Nada foi agendado.",
  ja_existe: "Já há uma mensagem agendada nesta conversa. Reprograme ou cancele aquela antes.",
  outro_retorno: "Este contato já tem um retorno marcado. Nada foi agendado.",
  substituida_mudou:
    "A mensagem que você ia reprogramar já saiu ou foi cancelada. Atualize a lista.",
  chave_ja_usada: "Este agendamento já foi usado. Abra o formulário de novo.",
  ocupado: "O contato está em outra operação agora. Tente de novo em instantes.",
  horario_invalido: "Data ou hora inválida.",
  cedo_demais: "Escolha um horário pelo menos 1 minuto à frente.",
  longe_demais: "Escolha um horário em até 30 dias.",
  depois_da_janela:
    "Nesse horário a janela de 24 horas do WhatsApp estará fechada e texto livre não sai. Escolha um horário mais cedo.",
};

/** A conversa é visível para esta sessão? (a mesma RLS da Inbox) */
async function conversaVisivel(orgId: string, id: string): Promise<boolean | "erro"> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("conversations")
    .select("id")
    .eq("organization_id", orgId)
    .eq("id", id)
    .maybeSingle();
  if (error) return "erro";
  return !!data;
}

async function autorizar(id: string) {
  const requestId = randomUUID();
  const authz = await requireRole("agent", { requestId, resource: "conversations" });
  if (!authz.ok) return { ok: false, resposta: authz.response } as const;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  if (!z.string().uuid().safeParse(id).success)
    return {
      ok: false,
      resposta: fail("not_found", t("Conversa não encontrada."), 404, { requestId }),
    } as const;
  const visivel = await conversaVisivel(authz.org.orgId, id);
  if (visivel === "erro")
    return {
      ok: false,
      resposta: fail("internal_error", t("Erro ao carregar."), 500, { requestId }),
    } as const;
  if (!visivel)
    return {
      ok: false,
      resposta: fail("not_found", t("Conversa não encontrada."), 404, { requestId }),
    } as const;
  return { ok: true, requestId, t, user: authz.user, orgId: authz.org.orgId } as const;
}

export async function GET(_req: NextRequest, { params }: RouteParams): Promise<Response> {
  const { id } = await params;
  const a = await autorizar(id);
  if (!a.ok) return a.resposta;
  if (new URL(_req.url).searchParams.get("opcoes") === "1")
    return ok(await opcoesDaAgendada(getRequestPool(), a.orgId, id, a.user.id), {
      requestId: a.requestId,
    });
  const lista = await listarMensagensC01(getRequestPool(), {
    organizationId: a.orgId,
    conversationId: id,
    agora: new Date(),
  });
  if (!lista)
    return fail("not_found", a.t("Conversa não encontrada."), 404, { requestId: a.requestId });
  return ok(lista, { requestId: a.requestId });
}

export async function POST(req: NextRequest, { params }: RouteParams): Promise<Response> {
  const { id } = await params;
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const a = await autorizar(id);
  if (!a.ok) return a.resposta;
  const parsed = corpoSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return fail("validation_failed", a.t("Dados inválidos."), 422, { requestId: a.requestId });
  const corpo = parsed.data;
  const pool = getRequestPool();
  let r: ResultadoDoAgendamento = { ok: false, codigo: "ocupado" };
  // A trava do contato é de tentativa única: um clique repetido ou uma compra no mesmo instante espera um pouco.
  for (let i = 0; i < 4 && !r.ok && r.codigo === "ocupado"; i++) {
    if (i > 0) await new Promise((fim) => setTimeout(fim, 250));
    r = await agendarMensagemC01(pool, {
      organizationId: a.orgId,
      conversationId: id,
      autor: { id: a.user.id, nome: a.user.full_name },
      texto: corpo.texto,
      escolha: corpo.escolha,
      destinoConfirmado: corpo.destino_confirmado,
      para: instanteDeBrasilia(corpo.data, corpo.hora),
      chave: corpo.chave,
      substituirId: corpo.substituir_id ?? null,
      agora: new Date(),
    });
  }
  if (r.ok) return ok(r, { requestId: a.requestId, status: r.ja_estava ? 200 : 201 });
  return fail(r.codigo, a.t(RECUSAS[r.codigo]), DO_FORMULARIO.includes(r.codigo) ? 422 : 409, {
    requestId: a.requestId,
    details: r.quando ? { quando: r.quando } : undefined,
  });
}

export async function DELETE(req: NextRequest, { params }: RouteParams): Promise<Response> {
  const { id } = await params;
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const a = await autorizar(id);
  if (!a.ok) return a.resposta;
  const agendamento = new URL(req.url).searchParams.get("agendamento") ?? "";
  if (!z.string().uuid().safeParse(agendamento).success)
    return fail("validation_failed", a.t("Dados inválidos."), 422, { requestId: a.requestId });
  const r = await cancelarMensagemC01(getRequestPool(), {
    organizationId: a.orgId,
    conversationId: id,
    id: agendamento,
  });
  if (r === "cancelada") return ok({ cancelada: true }, { requestId: a.requestId });
  if (r === "nao_encontrada")
    return fail("not_found", a.t("Agendamento não encontrado."), 404, { requestId: a.requestId });
  if (r === "ocupado")
    return fail(
      "ocupado",
      a.t("A mensagem está sendo enviada agora. Atualize em instantes para ver o resultado."),
      409,
      { requestId: a.requestId },
    );
  return fail("ja_encerrada", a.t("Esta mensagem já saiu ou já foi cancelada."), 409, {
    requestId: a.requestId,
  });
}
