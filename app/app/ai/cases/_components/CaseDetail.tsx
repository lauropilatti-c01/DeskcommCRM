"use client";

import { useLocaleDeData } from "@/hooks/i18n/useLocaleDeData";
import { formatDistanceToNowStrict } from "date-fns";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { CaseConversationPanel } from "./CaseConversationPanel";

import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useCase } from "@/hooks/ai/useCases";
import { STATUS_BADGE_VARIANT, STATUS_LABEL, caseEventLabel } from "@/lib/ai/case-copy";
import { useT } from "@/hooks/i18n/useT";
import { CaseChatPanel } from "./CaseChatPanel";
import { CaseReplyPanel } from "./CaseReplyPanel";

export function CaseDetail({ caseId }: { caseId: string | null }) {
  const localeDaData = useLocaleDeData();
  const t = useT();
  const [contexto, setContexto] = useState(false);
  const { data, isLoading, isError, refetch } = useCase(caseId);

  if (caseId === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 py-16 text-center">
        <p className="text-sm font-medium">{t("Selecione um caso à esquerda")}</p>
        <p className="text-xs text-muted-foreground">
          {t("Os detalhes e a resposta aparecem aqui.")}
        </p>
      </div>
    );
  }

  if (isError) {
    return (
      <div role="alert" className="space-y-3 p-3 text-sm">
        <p>{t("Não foi possível carregar este caso. Confira seu acesso ou tente novamente.")}</p>
        <Button variant="outline" onClick={() => void refetch()}>
          {t("Tentar novamente")}
        </Button>
      </div>
    );
  }

  if (isLoading || !data) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold break-words">
            {data.contact_name ?? t("Contato sem nome")}
          </h2>
          <p className="text-xs text-muted-foreground">{data.contact_phone ?? t("Sem telefone")}</p>
          <Link
            className="text-xs underline underline-offset-4"
            href={`/app/inbox/${data.conversation_id}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("Ver conversa")}
          </Link>
        </div>
        <div className="flex items-center gap-2">
          {data.source === "guardrail_autofallback" ? (
            <Badge
              variant="neutral"
              title={t(
                "Aberto automaticamente pelo sistema — a IA prometeu passar pra humano mas não abriu o caso, então o sistema abriu por ela.",
              )}
            >
              {t("Aberto automaticamente")}
            </Badge>
          ) : null}
          <Badge variant={STATUS_BADGE_VARIANT[data.status]}>{t(STATUS_LABEL[data.status])}</Badge>
        </div>
      </header>

      <h3 className="text-base font-semibold break-words">{data.title}</h3>
      <div className="flex gap-2 xl:hidden" aria-label={t("Visualização do caso")}>
        <Button
          variant={contexto ? "outline" : "default"}
          aria-pressed={!contexto}
          onClick={() => setContexto(false)}
        >
          {t("Pendência")}
        </Button>
        <Button
          variant={contexto ? "default" : "outline"}
          aria-pressed={contexto}
          onClick={() => setContexto(true)}
        >
          {t("Conversa e anexos")}
        </Button>
      </div>
      <div className="grid min-w-0 gap-4 xl:grid-cols-2">
        <div className={cn("min-w-0 xl:block", !contexto && "hidden")}>
          <CaseConversationPanel key={data.conversation_id} conversationId={data.conversation_id} />
        </div>
        <div className={cn("min-w-0 space-y-4 xl:block", contexto && "hidden")}>
          <div className="space-y-3">
            <div className="rounded-lg border border-border p-3">
              <p className="text-xs font-medium text-muted-foreground">{t("Pedido da IA")}</p>
              <p className="mt-1 text-sm break-words whitespace-pre-wrap">{data.summary}</p>
            </div>
            <div className="rounded-lg border border-border p-3">
              <p className="text-xs font-medium text-muted-foreground">
                {t("Por que a IA travou")}
              </p>
              <p className="mt-1 text-sm break-words whitespace-pre-wrap">{data.blocker}</p>
            </div>
          </div>

          <CaseReplyPanel key={data.id} caseId={data.id} status={data.status} />
        </div>
      </div>

      {/* Consulta interna separada da decisão; os testes usam identificadores explícitos. */}
      <CaseChatPanel key={data.id} caseId={data.id} />

      <div>
        <h3 className="mb-2 text-sm font-semibold">{t("Linha do tempo")}</h3>
        <ul className="space-y-2">
          {data.events.map((ev) => (
            <li key={ev.id} className="text-xs text-muted-foreground">
              <span className="text-text">{t(caseEventLabel(ev))}</span>
              {ev.body ? <>: {ev.body}</> : null}
              {" · "}
              {formatDistanceToNowStrict(new Date(ev.created_at), {
                addSuffix: true,
                locale: localeDaData,
              })}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
