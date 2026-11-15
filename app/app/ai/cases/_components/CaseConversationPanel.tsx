"use client";

import { useMemo } from "react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { MessageBubble } from "@/components/inbox/MessageBubble";
import { useMessagesRealtime } from "@/hooks/inbox/useMessagesRealtime";
import { useT } from "@/hooks/i18n/useT";
import { separarReacoes } from "@/lib/inbox/reacoes-no-fio";

/** Mesma leitura autenticada do Inbox; nenhuma ação de envio, assunção ou edição. */
export function CaseConversationPanel({ conversationId }: { conversationId: string }) {
  const t = useT();
  const q = useMessagesRealtime(conversationId);
  const messages = useMemo(() => {
    const unique = new Map((q.data?.pages.flatMap((p) => p.data) ?? []).map((m) => [m.id, m]));
    return [...unique.values()].sort(
      (a, b) => a.sent_at.localeCompare(b.sent_at) || a.id.localeCompare(b.id),
    );
  }, [q.data]);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const { falas, reacoesPorAlvo } = useMemo(() => separarReacoes(messages), [messages]);

  return (
    <section
      aria-label={t("Conversa e anexos")}
      className="min-w-0 rounded-lg border border-border"
    >
      <header className="border-b border-border p-3">
        <h3 className="text-sm font-semibold">{t("Conversa e anexos")}</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("Somente leitura. Consultar não assume o atendimento.")}
        </p>
      </header>
      <div
        className="max-h-[36rem] min-h-32 space-y-3 overflow-y-auto p-3"
        tabIndex={0}
        aria-label={t("Histórico da conversa")}
      >
        {q.isError ? (
          <div role="alert" className="space-y-2 text-sm">
            <p>
              {t("Não foi possível carregar a conversa. Confira seu acesso ou tente novamente.")}
            </p>
            <Button variant="outline" onClick={() => void q.refetch()}>
              {t("Tentar novamente")}
            </Button>
          </div>
        ) : q.isLoading ? (
          <>
            <Skeleton className="h-16 w-4/5" />
            <Skeleton className="ml-auto h-16 w-4/5" />
          </>
        ) : (
          <>
            {q.hasNextPage ? (
              <Button
                variant="outline"
                className="w-full"
                disabled={q.isFetchingNextPage}
                onClick={() => void q.fetchNextPage()}
              >
                {q.isFetchingNextPage ? t("Carregando...") : t("Carregar mensagens anteriores")}
              </Button>
            ) : null}
            {falas.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t("Nenhuma mensagem disponível nesta conversa.")}
              </p>
            ) : null}
            {falas.map((message, index) => (
              <div key={message.id} className="min-w-0 [&_.w-60]:max-w-full [&_a]:max-w-full">
                {index === 0 ||
                format(new Date(message.sent_at), "yyyy-MM-dd") !==
                  (falas[index - 1]
                    ? format(new Date(falas[index - 1]!.sent_at), "yyyy-MM-dd")
                    : null) ? (
                  <p className="mb-3 text-center text-xs text-muted-foreground">
                    {format(new Date(message.sent_at), "dd/MM/yyyy")}
                  </p>
                ) : null}
                <MessageBubble
                  readOnly
                  message={message}
                  citada={
                    message.reply_to_message_id ? byId.get(message.reply_to_message_id) : undefined
                  }
                  reacoes={reacoesPorAlvo.get(message.id)}
                />
              </div>
            ))}
          </>
        )}
      </div>
    </section>
  );
}
