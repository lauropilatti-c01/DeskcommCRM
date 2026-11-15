/** C01: chamado, sino e proteção da atribuição no MESMO commit do chamador. */
import type { Queryable } from "@/lib/agent-engine/queue/queue";
import { encerrarChamadoPelaPessoa } from "@/lib/agent-engine/agent/human-cases";

/** Exige cliente dentro de transação. Locks: contato → conversa → caso. */
export async function encerrarCasoPreservandoAtendimento(
  db: Queryable, organizationId: string, caseId: string, actorUserId: string,
  note: string, conversationId: string, contactId: string | null,
): Promise<boolean> {
  if (contactId !== null) {
    await db.query("select public.fn_service_lock($1, $2)", [organizationId, contactId]);
  }
  const conversa = await db.query(
    `select id from public.conversations
      where organization_id = $1 and id = $2 and contact_id is not distinct from $3::uuid
      for update`,
    [organizationId, conversationId, contactId],
  );
  if (conversa.rowCount === 0) return false;
  // Não fechar um caso movido/respondido depois da leitura de autorização.
  const caso = await db.query(
    `select id from public.agent_cases
      where organization_id = $1 and id = $2 and conversation_id = $3 and status = 'awaiting_human'
      for update`,
    [organizationId, caseId, conversationId],
  );
  if (caso.rowCount === 0) return false;
  if (!await encerrarChamadoPelaPessoa(db, organizationId, caseId, actorUserId, note)) return false;
  // Não assume nem transforma cancelamento em opt-out. Cancelar conta como
  // atividade humana somente nesta atribuição, pelo prazo já configurado.
  // Guardar o timestamp no formato JSON do banco conserva inclusive microssegundos.
  await db.query(
    `update public.conversations
        set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
          'c01_human_control', jsonb_build_object(
            'case_id', $3::text, 'assigned_to_user_id', assigned_to_user_id,
            'assigned_at', assigned_at, 'cancelled_at', clock_timestamp()))
      where organization_id = $1 and id = $2
        and assigned_to_user_id is not null and assigned_at is not null`,
    [organizationId, conversationId, caseId],
  );
  return true;
}
