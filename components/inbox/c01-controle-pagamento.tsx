"use client";
/**
 * (C01, c01.38) Controle e Pagamento na conversa: ligar, desligar, estado e próximo envio.
 * Regras no servidor (`app/api/v1/conversations/[id]/c01-controle-pagamento`); esta tela só
 * mostra o que ele devolve. Sem fluxo publicado, o botão fica desabilitado com o motivo.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import type { EstadoC01CP } from "@/lib/followup/c01-controle-pagamento-runtime";
import { useIdioma } from "@/lib/i18n/IdiomaProvider";

const chave = (id: string) => ["c01-controle-pagamento", id] as const;

export function C01ControlePagamento({ conversationId }: { conversationId: string }) {
  const t = useT();
  const idioma = useIdioma();
  const qc = useQueryClient();
  const estado = useQuery({
    queryKey: chave(conversationId),
    queryFn: () => apiClient.get<{ data: EstadoC01CP[] }>(`/api/v1/conversations/${conversationId}/c01-controle-pagamento`),
    select: (r) => r.data,
    // O próximo envio muda sem a tela saber (motor, resposta do cliente): relê de tempos em tempos.
    refetchInterval: 60_000,
  });
  const alterar = useMutation({
    mutationFn: (body: { tipo: EstadoC01CP["tipo"]; acao: "ligar" | "desligar" }) =>
      apiClient.post(`/api/v1/conversations/${conversationId}/c01-controle-pagamento`, body),
    onError: showApiError,
    onSettled: () => qc.invalidateQueries({ queryKey: chave(conversationId) }),
  });
  if (!estado.data) return null;

  const hora = (v: string) =>
    new Date(v).toLocaleString(idioma, { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

  return (
    <section className="space-y-3" aria-label={t("Controle e Pagamento")}>
      {estado.data.map((e) => {
        const situacao = e.ligado
          ? e.aguardaResposta
            ? t("Ligado. Começa depois da sua próxima resposta ao cliente.")
            : t("Ligado")
          : t("Desligado");
        const motivoId = `c01-cp-motivo-${e.tipo}`;
        return (
          <div key={e.tipo} className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-text">{t(e.nome)}</p>
                <p className="text-xs text-muted-foreground">{situacao}</p>
              </div>
              <Button
                size="sm"
                variant={e.ligado ? "outline" : "default"}
                className="h-7 text-xs shrink-0"
                disabled={alterar.isPending || (!e.ligado && !e.podeLigar)}
                aria-describedby={e.motivo ? motivoId : undefined}
                onClick={() => alterar.mutate({ tipo: e.tipo, acao: e.ligado ? "desligar" : "ligar" })}
              >
                {e.ligado ? t("Desligar") : t("Ligar")}
              </Button>
            </div>
            {e.proximoEnvio ? (
              <p className="text-xs text-muted-foreground">
                {t("Próximo envio")}: {hora(e.proximoEnvio)} ({t("horário de Brasília")})
              </p>
            ) : null}
            {e.motivo ? (
              <p id={motivoId} className="text-xs text-muted-foreground">
                {e.detalhe && typeof e.detalhe.fluxo === "string" ? `${e.motivo} (${e.detalhe.fluxo})` : e.motivo}
              </p>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
