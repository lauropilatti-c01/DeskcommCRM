/** (C01, -c01.39) Pedido 8: depois do preço e do link da página de oferta, aceitos pelo
 * canal no mesmo turno (na mesma bolha ou em bolhas separadas), a conversa passa à fila da
 * equipe no fim do turno, uma vez, sem aviso ao lead. OFF sem configuração.
 */
import { z } from 'zod';
import type { Queryable } from '../queue/queue';
import type { ChannelSendResult } from '../channel-adapter';
import type { OrigemC01 } from '@/lib/followup/c01-origem';
import { valoresEmDinheiro } from '../guardrails/valor-de-ferramenta';

const schema = z.object({ enabled: z.boolean() }).strict();
export async function lerPassagemAposPreco(db: Queryable, org: string): Promise<boolean> {
  try {
    const { rows } = await db.query<{ policy: unknown }>(
      "select settings->'c01_passagem_apos_preco' as policy from organizations where id = $1", [org],
    );
    return schema.safeParse(rows[0]?.policy).data?.enabled === true;
  } catch { return false; }
}

/** O que a bolha que o canal aceitou agora levou: o link de oferta que a consulta deste turno
 * devolveu (`link`) e um preço (`preco`: valor em dinheiro, "R$ …" ou "… reais", que a consulta
 * deste turno devolveu; "12x", número solto ou de link não contam). Só `sent` é aceite:
 * `already_sent` é de execução anterior; `unavailable`, `failed` e `blocked` não saíram.
 */
export function marcasDoPrecoComLink(
  body: string | undefined,
  origem: OrigemC01 | undefined,
  resultado: ChannelSendResult,
  preview: boolean,
  valoresDaConsulta: ReadonlySet<number>,
): { link: boolean; preco: boolean } {
  // `queued` não é aceite do provedor: é a linha que o CRM segura com a sessão do canal fora (app/api/v1/messages/_handler.ts, `channel_session_not_working`; edge/crm/send-ledger.ts: só sent/delivered/read confirmam entrega).
  const aceito = !preview && resultado.kind === 'sent';
  return {
    link: aceito && origem?.kind === 'oferta',
    preco: aceito && valoresEmDinheiro(body ?? '').some((v) => valoresDaConsulta.has(v)),
  };
}
