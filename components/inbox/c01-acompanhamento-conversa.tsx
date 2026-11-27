"use client";

/**
 * (C01, c01.38) Painel "Acompanhamento" da conversa, montado em `InboxLayout.tsx`.
 *
 * Hoje tem a seção "Mensagem com hora marcada": a pessoa da equipe escreve o texto dela, escolhe
 * data e hora de Brasília, vê a prévia (data, hora, texto, para quem) e agenda. Se o cliente
 * escrever antes do horário, a mensagem não sai. A lista mostra o que está marcado e o que
 * aconteceu, com Cancelar e Reprogramar. A regra mora em `lib/followup/c01-mensagem-agendada.ts`.
 *
 * PONTO DE EXTENSÃO: outras seções (Controle, Pagamento) entram como `children`, depois desta,
 * cada uma no seu arquivo `c01-`. A montagem fica em `InboxLayout.tsx`, ao lado de `PedidosDaIA`:
 *   <C01AcompanhamentoConversa key={...} conversationId={id}><C01Controle ... /></C01AcompanhamentoConversa>
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import { randomId } from "@/lib/random-id";

type Situacao =
  | "agendada"
  | "cliente_respondeu"
  | "cancelada"
  | "enviada"
  | "nao_enviada"
  | "em_envio"
  | "sem_confirmacao";

interface Item {
  id: string;
  para: string;
  texto: string;
  criado_por_nome: string | null;
  situacao: Situacao;
  motivo: string | null;
  enviada_em: string | null;
}
interface Lista {
  itens: Item[];
  destino: { nome: string | null; telefone: string | null };
}

const SITUACOES: Record<Situacao, string> = {
  agendada: "Agendada",
  cliente_respondeu: "Não vai sair: o cliente respondeu antes",
  cancelada: "Cancelada",
  enviada: "Enviada",
  nao_enviada: "Não enviada",
  em_envio: "Enviando",
  sem_confirmacao: "Sem confirmação de envio",
};
const MOTIVOS = {
  lead_respondeu: "o cliente respondeu antes do horário",
  cancelada_pela_equipe: "cancelada pela equipe",
  reprogramada: "reprogramada",
  janela_fechada: "a janela de 24 horas do WhatsApp fechou",
  outra_pessoa_assumiu: "outra pessoa assumiu a conversa",
  sem_acesso: "quem agendou não tem mais acesso à conversa",
  conversa_encerrada: "a conversa foi encerrada",
  conversa_indisponivel: "a conversa não está mais disponível",
  contato_restrito: "o contato não pode receber mensagens",
  nao_contatar: "o contato está marcado como não chamar",
  envio_recusado: "o canal recusou o envio",
  atendimento_mudou: "o atendimento mudou antes do horário",
  atendimento_interrompido: "o atendimento foi interrompido antes do horário",
  org_suspended: "o atendimento da empresa estava parado",
  entrega_indeterminada:
    "o envio foi interrompido e pode ter saído; confira a conversa antes de mandar de novo",
} satisfies Record<string, string>;

/** Brasília sem horário de verão (a mesma conta do servidor): { data, hora } de um instante. */
function emBrasilia(ms: number): { data: string; hora: string } {
  const s = new Date(ms - 3 * 3_600_000).toISOString();
  return { data: s.slice(0, 10), hora: s.slice(11, 16) };
}
const dataBr = (data: string) => data.split("-").reverse().join("/");

function formularioVazio() {
  const { data, hora } = emBrasilia(Math.ceil((Date.now() + 3_600_000) / 900_000) * 900_000);
  return { texto: "", data, hora, chave: randomId(), substituirId: null as string | null };
}

export function C01AcompanhamentoConversa({
  conversationId,
  children,
}: {
  conversationId: string;
  children?: ReactNode;
}) {
  const t = useT();
  const qc = useQueryClient();
  const chave = ["c01-agendadas", conversationId];
  const [form, setForm] = useState(formularioVazio);
  const [aberto, setAberto] = useState(false);

  const lista = useQuery({
    queryKey: chave,
    queryFn: () =>
      apiClient
        .get<{ data: Lista }>(`/api/v1/conversations/${conversationId}/c01-agendadas`)
        .then((r) => r.data),
    enabled: aberto,
    refetchInterval: aberto ? 30_000 : false,
  });

  const agendar = useMutation({
    mutationFn: () =>
      apiClient.post(`/api/v1/conversations/${conversationId}/c01-agendadas`, {
        texto: form.texto,
        data: form.data,
        hora: form.hora,
        chave: form.chave,
        substituir_id: form.substituirId,
      }),
    onError: showApiError,
    onSuccess: () => {
      setForm(formularioVazio());
      void qc.invalidateQueries({ queryKey: chave });
    },
  });

  const cancelar = useMutation({
    mutationFn: (id: string) =>
      apiClient.delete(
        `/api/v1/conversations/${conversationId}/c01-agendadas?agendamento=${encodeURIComponent(id)}`,
      ),
    onError: showApiError,
    onSettled: () => void qc.invalidateQueries({ queryKey: chave }),
  });

  const itens = lista.data?.itens ?? [];
  const marcada = itens.some((i) => i.situacao === "agendada");
  const destino = lista.data?.destino;
  const podeAgendar =
    form.texto.trim().length > 0 && !!form.data && !!form.hora && !agendar.isPending;

  return (
    <details
      className="border-b border-border px-4 py-1.5 text-sm"
      onToggle={(e) => setAberto(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">{t("Acompanhamento")}</summary>
      <div className="max-h-[50vh] overflow-auto">
        <section className="space-y-3 py-2" aria-label={t("Mensagem com hora marcada")}>
          <h3 className="font-medium">{t("Mensagem com hora marcada")}</h3>
          {lista.isLoading && <p className="text-muted-foreground">{t("Carregando…")}</p>}
          {itens.length > 0 && (
            <ul className="space-y-2">
              {itens.map((i) => {
                const { data, hora } = emBrasilia(Date.parse(i.para));
                return (
                  <li key={i.id} className="rounded-md border border-border p-2">
                    <p className="text-xs text-muted-foreground">
                      {dataBr(data)} {hora} ({t("Brasília")}) · {t(SITUACOES[i.situacao])}
                      {i.motivo && i.motivo in MOTIVOS && i.situacao !== "cliente_respondeu"
                        ? `: ${t(MOTIVOS[i.motivo as keyof typeof MOTIVOS])}`
                        : ""}
                    </p>
                    <p className="break-words whitespace-pre-wrap">{i.texto}</p>
                    {i.situacao === "agendada" && (
                      <div className="mt-1 flex gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            setForm({
                              texto: i.texto,
                              data,
                              hora,
                              chave: randomId(),
                              substituirId: i.id,
                            })
                          }
                        >
                          {t("Reprogramar")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={cancelar.isPending}
                          onClick={() => cancelar.mutate(i.id)}
                        >
                          {t("Cancelar")}
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {(!marcada || form.substituirId) && (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (podeAgendar) agendar.mutate();
              }}
            >
              <Textarea
                aria-label={t("Texto da mensagem")}
                placeholder={t("O texto sai exatamente como você escrever.")}
                value={form.texto}
                maxLength={4096}
                rows={3}
                onChange={(e) => setForm({ ...form, texto: e.target.value })}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="date"
                  aria-label={t("Data")}
                  className="w-auto"
                  value={form.data}
                  onChange={(e) => setForm({ ...form, data: e.target.value })}
                />
                <Input
                  type="time"
                  aria-label={t("Hora")}
                  className="w-auto"
                  value={form.hora}
                  onChange={(e) => setForm({ ...form, hora: e.target.value })}
                />
                <span className="text-xs text-muted-foreground">{t("Horário de Brasília")}</span>
              </div>
              {form.texto.trim() && (
                <p className="rounded-md bg-muted p-2 text-xs">
                  {t("Prévia")}: {dataBr(form.data)} {form.hora} ({t("Brasília")})
                  {destino
                    ? ` · ${t("para")} ${[destino.nome, destino.telefone].filter(Boolean).join(" ")}`
                    : ""}
                  <br />
                  {t("Se o cliente escrever antes desse horário, a mensagem não sai.")}
                </p>
              )}
              <div className="flex gap-2">
                <Button type="submit" size="sm" disabled={!podeAgendar}>
                  {form.substituirId ? t("Reprogramar") : t("Agendar")}
                </Button>
                {form.substituirId && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setForm(formularioVazio())}
                  >
                    {t("Voltar")}
                  </Button>
                )}
              </div>
            </form>
          )}
        </section>
        {children}
      </div>
    </details>
  );
}
