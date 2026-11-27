/**
 * (C01, -c01.39) A etiqueta "não chamar": desliga todo envio AUTOMÁTICO para o contato.
 *
 * Vale no contato (`contacts.tags`) ou em qualquer negócio dele (`crm_leads.tags`), o mesmo
 * critério do disparo de lista. Não cala a resposta a quem escreveu, nem o envio de uma pessoa
 * da equipe (esse só ganha o aviso na conversa). Tirar a etiqueta libera os envios seguintes.
 * As etiquetas são gravadas normalizadas (`tag-normalizada.ts`), então o banco compara exato.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { normalizarTag } from "./tag-normalizada";

export const ETIQUETA_NAO_CONTATAR = "nao-contatar";

export function temEtiquetaNaoContatar(tags: readonly unknown[] | null | undefined): boolean {
  return (tags ?? []).some((t) => typeof t === "string" && normalizarTag(t) === ETIQUETA_NAO_CONTATAR);
}

/** Etiqueta no contato (as que já vieram da leitura dele) ou em algum negócio dele. Falha de leitura sobe. */
export async function contatoNaoContatar(
  sb: SupabaseClient,
  orgId: string,
  contactId: string,
  tagsDoContato?: readonly unknown[] | null,
): Promise<boolean> {
  if (temEtiquetaNaoContatar(tagsDoContato)) return true;
  const { data, error } = await sb
    .from("crm_leads")
    .select("id")
    .eq("organization_id", orgId)
    .eq("contact_id", contactId)
    .contains("tags", [ETIQUETA_NAO_CONTATAR])
    .limit(1);
  if (error) throw new Error(`nao_contatar_leitura: ${error.message}`);
  return (data ?? []).length > 0;
}

/** Releitura completa (etiquetas do contato e dos negócios), para o último corte antes do provedor. */
export async function contatoNaoContatarRelido(
  sb: SupabaseClient,
  orgId: string,
  contactId: string,
): Promise<boolean> {
  const { data, error } = await sb
    .from("contacts")
    .select("tags")
    .eq("organization_id", orgId)
    .eq("id", contactId)
    .maybeSingle();
  if (error) throw new Error(`nao_contatar_leitura: ${error.message}`);
  return contatoNaoContatar(sb, orgId, contactId, (data as { tags?: unknown[] | null } | null)?.tags ?? null);
}

/** O mesmo critério em SQL, para quem lê o contato à mão (`c` = apelido de `contacts`). */
export const sqlNaoContatar = (c = "c") =>
  `('${ETIQUETA_NAO_CONTATAR}' = any(${c}.tags) or exists (select 1 from crm_leads nc_l
     where nc_l.organization_id = ${c}.organization_id and nc_l.contact_id = ${c}.id
       and '${ETIQUETA_NAO_CONTATAR}' = any(nc_l.tags)))`;
