"use client";

import { useT } from "@/hooks/i18n/useT";
import type { Conversation } from "@/lib/types/messaging";

/** Dentro da conversa selecionada, cada título abre o caso correspondente. */
export function PedidosDaMarina({ pedidos }: Pick<Conversation, "pedidos">) {
  const t = useT();
  if (!pedidos?.length) return null;
  return (
    <details className="border-b border-border px-4 py-1.5 text-sm">
      <summary className="cursor-pointer font-medium">{t("Pedidos da Marina")} ({pedidos.length})</summary>
      <ul className="max-h-32 overflow-auto py-1">
        {pedidos.map(pedido => (
          <li key={pedido.id}>
            <a href={`/app/ai/cases?caso=${encodeURIComponent(pedido.id)}`} target="_blank"
              rel="noopener noreferrer" className="block break-words py-1 text-accent underline">
              {pedido.title || t("Abrir pedido")}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
