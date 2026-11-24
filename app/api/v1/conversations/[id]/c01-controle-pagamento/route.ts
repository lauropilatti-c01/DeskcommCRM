/**
 * (C01, c01.38) Controle e Pagamento da conversa.
 *
 * GET  — estado dos dois acompanhamentos para a pessoa logada: ligado, pode ligar (ou o motivo),
 *        próximo envio previsto.
 * POST — `{ tipo: "controle" | "pagamento", acao: "ligar" | "desligar" }` (manager+, como a
 *        inscrição manual de fluxos). Ligar exige ser a dona atual da conversa; desligar, só o
 *        acesso à conversa, e cancela apenas os envios futuros daquela sequência.
 *
 * Os textos e o fluxo são configuração: sem fluxo publicado e aprovado, nada liga.
 * Regras: `lib/followup/c01-controle-pagamento.ts`; banco: `c01-controle-pagamento-runtime.ts`.
 */
import { requireSupportWrite } from "@/lib/impersonate/support";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { TIPOS_C01_CP } from "@/lib/followup/c01-controle-pagamento";
import { desligarC01CP, estadoC01CP, ligarC01CP } from "@/lib/followup/c01-controle-pagamento-runtime";
import { traduzir } from "@/lib/i18n/dicionario";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const corpoSchema = z.strictObject({ tipo: z.enum(TIPOS_C01_CP), acao: z.enum(["ligar", "desligar"]) });

type RouteCtx = { params: Promise<{ id: string }> };

/** A conversa precisa ser visível para quem chama (RLS da sessão), antes de qualquer leitura de serviço. */
async function conversaVisivel(orgId: string, id: string): Promise<boolean> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("conversations").select("id").eq("organization_id", orgId).eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return !!data;
}

export async function GET(_req: NextRequest, ctx: RouteCtx): Promise<Response> {
  const requestId = randomUUID();
  const { id } = await ctx.params;
  if (!UUID_RX.test(id)) return fail("invalid_request", "id inválido.", 400, { requestId });
  const authz = await requireRole("viewer", { requestId, resource: "conversations" });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  if (!(await conversaVisivel(authz.org.orgId, id))) return fail("not_found", t("Conversa não encontrada."), 404, { requestId });
  const estado = await estadoC01CP(getRequestPool(), { organizationId: authz.org.orgId, conversationId: id, userId: authz.user.id });
  if (!estado) return fail("not_found", t("Conversa não encontrada."), 404, { requestId });
  return ok(estado.map((e) => ({ ...e, motivo: e.motivo ? t(e.motivo) : null })), { requestId });
}

export async function POST(req: NextRequest, ctx: RouteCtx): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const { id } = await ctx.params;
  if (!UUID_RX.test(id)) return fail("invalid_request", "id inválido.", 400, { requestId });
  const authz = await requireRole("manager", { requestId, resource: "followup_enrollments" });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return fail("invalid_request", t("Body JSON inválido."), 400, { requestId });
  }
  const parsed = corpoSchema.safeParse(raw);
  if (!parsed.success)
    return fail("validation_failed", t("Campos inválidos."), 422, { requestId, details: parsed.error.flatten() });
  if (!(await conversaVisivel(authz.org.orgId, id))) return fail("not_found", t("Conversa não encontrada."), 404, { requestId });

  const { tipo, acao } = parsed.data;
  const base = { organizationId: authz.org.orgId, conversationId: id, userId: authz.user.id, tipo, now: new Date() };
  const r =
    acao === "ligar"
      ? await ligarC01CP({ db: getRequestPool(), admin: createAdminClient() }, { ...base, requestId })
      : await desligarC01CP(getRequestPool(), base);
  if (!r.ok) return fail(r.code, t(r.message), r.status, { requestId, ...(r.details ? { details: r.details } : {}) });

  // Rastro: ligar audita `followup_enrollment.created`; desligar grava `cancelled_manual` com quem desligou.
  return ok({ tipo, situacao: r.situacao }, { requestId });
}
