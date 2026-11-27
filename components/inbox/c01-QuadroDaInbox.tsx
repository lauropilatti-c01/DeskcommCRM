"use client";
/**
 * C01 — Lista ou Quadro na Inbox (história CRM-AC23-06).
 *
 * O quadro usa a MESMA consulta da lista (`listQuery`, montada no InboxLayout):
 * mesmos filtros, permissões e páginas. Não há leitura nova aqui. O clique no
 * cartão chama o mesmo `onSelect(id)` da lista, que abre o histórico e a
 * resposta ao lado. A regra de coluna mora em `lib/inbox/c01-quadro.ts`.
 *
 * Uma coluna por vez, escolhida no seletor, porque a coluna da lista tem de 240
 * a 520 px: sete colunas lado a lado não cabem nem no computador. O seletor diz
 * a contagem de todas. A escolha fica no estado deste componente, que continua
 * montado quando o celular troca para a conversa (a lista só é escondida), então
 * ao voltar a coluna é a mesma.
 */
import { useEffect, useMemo, useState, type ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import { useAutomaticoAtivo } from "@/hooks/ai/useAutomaticoAtivo";
import { useChannelSessions } from "@/hooks/channels/useChannelSessions";
import { useT } from "@/hooks/i18n/useT";
import type { ConversationWithContact } from "@/hooks/inbox/useConversationsRealtime";
import {
  COLUNAS_DO_QUADRO,
  ROTULO_DA_COLUNA,
  montarQuadro,
  type ColunaDoQuadro,
  type RetornoDoCartao,
} from "@/lib/inbox/c01-quadro";
import { dataEmBrasilia, horaEmBrasilia } from "@/lib/comercial-operacoes/regras";
import { cn } from "@/lib/utils";

import { ConversationList } from "./ConversationList";
import { ConversationListItem } from "./ConversationListItem";

type PropsDaLista = ComponentProps<typeof ConversationList>;

const botaoDoSeletor =
  "inline-flex h-9 shrink-0 items-center gap-1 rounded-md border px-2.5 text-xs transition-colors lg:h-7 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent";

/** No lugar do `ConversationList`: as mesmas props, mais a escolha entre lista e quadro. */
export function C01ListaOuQuadro(props: PropsDaLista) {
  const t = useT();
  const [quadro, setQuadro] = useState(false);
  const [coluna, setColuna] = useState<ColunaDoQuadro>("alerta");
  const opcao = (ativo: boolean) =>
    cn(botaoDoSeletor, ativo ? "border-accent bg-accent-soft text-accent" : "border-border text-text-muted hover:text-text");
  return (
    <div className="flex h-full flex-col">
      <div role="group" aria-label={t("Modo de exibição")} className="flex gap-1 border-b border-border/70 px-3 py-1.5">
        <button type="button" aria-pressed={!quadro} onClick={() => setQuadro(false)} className={opcao(!quadro)}>
          {t("Lista")}
        </button>
        <button type="button" aria-pressed={quadro} onClick={() => setQuadro(true)} className={opcao(quadro)}>
          {t("Quadro")}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {quadro ? (
          <QuadroDaInbox
            listQuery={props.listQuery}
            selectedId={props.selectedId}
            onSelect={props.onSelect}
            onVisibleChange={props.onVisibleChange}
            coluna={coluna}
            onColuna={setColuna}
          />
        ) : (
          <ConversationList {...props} />
        )}
      </div>
    </div>
  );
}

function textoDoRetorno(r: RetornoDoCartao, t: (s: string) => string): string {
  if (r.hoje) return r.hora ? t("Retorno hoje às {hora}").replace("{hora}", r.hora) : t("Retorno hoje");
  const data = `${r.dia.slice(8, 10)}/${r.dia.slice(5, 7)}`;
  return r.hora
    ? t("Retorno em {data} às {hora}").replace("{data}", data).replace("{hora}", r.hora)
    : t("Retorno em {data}").replace("{data}", data);
}

// (C01, -c01.39) Última mensagem do CLIENTE em Brasília: "HH:mm" hoje, "dd/MM HH:mm" em outro dia.
function horaDoCliente(iso: string, agora: Date): string {
  const quando = horaEmBrasilia(iso) ?? "";
  return dataEmBrasilia(new Date(iso)) === dataEmBrasilia(agora) ? quando.slice(6) : quando;
}

export function QuadroDaInbox({
  listQuery: q,
  selectedId,
  onSelect,
  onVisibleChange,
  coluna,
  onColuna,
}: Pick<PropsDaLista, "listQuery" | "selectedId" | "onSelect" | "onVisibleChange"> & {
  coluna: ColunaDoQuadro;
  onColuna: (c: ColunaDoQuadro) => void;
}) {
  const t = useT();
  const automaticoDaOrg = useAutomaticoAtivo();
  const maisDeUmCanal = (useChannelSessions().data ?? []).length > 1;
  const items = useMemo(
    () => (q.data?.pages.flatMap((p) => p.data) ?? []) as ConversationWithContact[],
    [q.data],
  );
  // shortcut: "agora" é o do último render; um retorno que vira o dia só muda de coluna no próximo refetch da lista.
  const quadro = useMemo(() => montarQuadro(items, new Date(), automaticoDaOrg.data), [items, automaticoDaOrg.data]);
  const cartoes = quadro.colunas[coluna];
  const mostrarAtendente = new Set(items.map((i) => i.assigned_to_user_id).filter(Boolean)).size > 1;
  const semSinais = items.length > 0 && items.every((i) => !i.c01_quadro);

  useEffect(() => {
    onVisibleChange?.(cartoes.map((c) => c.conversa.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartoes]);

  if (q.isPending && items.length === 0) {
    return <p className="p-4 text-center text-sm text-muted-foreground">{t("Carregando…")}</p>;
  }
  if (q.isError && q.data === undefined) {
    return (
      <div className="p-4 text-center text-sm text-muted-foreground">
        <p>{t("Erro ao carregar conversas.")}</p>
        <Button size="sm" variant="outline" className="mt-2" onClick={() => q.refetch()}>
          {t("Tentar novamente")}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div
        role="group"
        aria-label={t("Colunas do quadro")}
        className="flex gap-1 overflow-x-auto border-b border-border/70 px-3 py-1.5 lg:flex-wrap lg:overflow-visible"
      >
        {COLUNAS_DO_QUADRO.map((c) => {
          const ativa = c === coluna;
          const n = quadro.colunas[c].length;
          return (
            <button
              key={c}
              type="button"
              aria-pressed={ativa}
              data-testid={`coluna-${c}`}
              onClick={() => onColuna(c)}
              className={cn(
                botaoDoSeletor,
                ativa
                  ? "border-accent bg-accent-soft text-accent"
                  : c === "alerta" && n > 0
                    ? "border-amber-500/40 bg-amber-500/10 text-text"
                    : "border-border text-text-muted hover:text-text",
              )}
            >
              {t(ROTULO_DA_COLUNA[c])}
              <span className="font-semibold tabular-nums">{n}</span>
            </button>
          );
        })}
      </div>
      <p className="px-3 py-1 text-[11px] text-text-muted" data-testid="contagem-do-quadro">
        {t("Carregadas: {n}").replace("{n}", String(quadro.total))}
        {quadro.fora > 0 && ` · ${t("Fora do quadro (Ganho ou Perdido): {n}").replace("{n}", String(quadro.fora))}`}
      </p>
      {semSinais && (
        <p className="px-3 pb-1 text-[11px] text-text-muted">
          {t("Etapas indisponíveis agora: as conversas aparecem em Sem etapa.")}
        </p>
      )}
      <section aria-label={t(ROTULO_DA_COLUNA[coluna])} className="min-h-0 flex-1 overflow-y-auto">
        {cartoes.length === 0 && (
          <p className="p-6 text-center text-xs text-text-subtle">{t("Nenhuma conversa carregada nesta coluna.")}</p>
        )}
        {cartoes.map(({ conversa, etapa, retorno }) => (
          <ConversationListItem
            key={conversa.id}
            conversation={conversa}
            isSelected={conversa.id === selectedId}
            onSelect={onSelect}
            mostrarCanal={maisDeUmCanal}
            mostrarAtendente={mostrarAtendente}
            automaticoDaOrg={automaticoDaOrg.data}
            c01Rodape={
              (etapa || retorno || conversa.last_inbound_at) && (
                <p className="mt-1 truncate text-[11px] text-text-muted" data-testid="rodape-do-cartao">
                  {etapa && `${t("Etapa:")} ${etapa}`}
                  {etapa && retorno && " · "}
                  {retorno && textoDoRetorno(retorno, t)}
                  {(etapa || retorno) && conversa.last_inbound_at && " · "}
                  {conversa.last_inbound_at &&
                    t("Cliente: {hora}").replace("{hora}", horaDoCliente(conversa.last_inbound_at, new Date()))}
                </p>
              )
            }
          />
        ))}
        {q.hasNextPage && (
          <div className="flex justify-center p-3">
            <Button size="sm" variant="outline" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>
              {q.isFetchingNextPage ? t("Carregando…") : t("Carregar mais")}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
