/** (C01, -c01.39) Pedido 8: depois do preço com o link da página de oferta, a conversa
 * passa à fila da equipe no fim do turno, sem aviso ao lead. OFF sem configuração.
 */
import { z } from 'zod';
import type { Queryable } from '../queue/queue';
import type { ChannelSendResult } from '../channel-adapter';
import type { OrigemC01 } from '@/lib/followup/c01-origem';

const schema = z.object({ enabled: z.boolean() }).strict();
export async function lerPassagemAposPreco(db: Queryable, org: string): Promise<boolean> {
  try {
    const { rows } = await db.query<{ policy: unknown }>(
      "select settings->'c01_passagem_apos_preco' as policy from organizations where id = $1", [org],
    );
    return schema.safeParse(rows[0]?.policy).data?.enabled === true;
  } catch { return false; }
}

/** A bolha levou o link de oferta que a consulta deste turno devolveu e o canal a aceitou
 * agora. `already_sent` é de execução anterior; `unavailable`, `failed` e `blocked` não saíram.
 */
export function precoComLinkSaiu(origem: OrigemC01 | undefined, resultado: ChannelSendResult, preview: boolean): boolean {
  return !preview && origem?.kind === 'oferta' && (resultado.kind === 'sent' || resultado.kind === 'queued');
}
