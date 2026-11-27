"use client";

/**
 * (C01, c01.38) Painel "Acompanhamento" da conversa, montado em `InboxLayout.tsx`.
 *
 * Na seção "Mensagem com hora marcada", a pessoa escolhe texto, modelo ou sequência, informa
 * data e hora de Brasília, confere a prévia e agenda. Se o cliente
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

import {
  CamposModeloAgendado,
  prepararModelo,
  referenciaModelo,
  referenciaSequencia,
  type EscolhaAgendada,
  type OpcoesAgendamento,
  type TipoDeAgendamento,
} from "./c01-escolha-agendada";

type Situacao =
  | "agendada"
  | "cliente_respondeu"
  | "cancelada"
  | "enviada"
  | "sequencia_iniciada"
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
  escolha?: EscolhaAgendada | { tipo: "texto" } | null;
}
type ConteudoDoAgendamento =
  { texto: string } | { escolha: EscolhaAgendada; destino_confirmado: string };
interface Lista {
  itens: Item[];
  destino: { nome: string | null; telefone: string | null };
}

const SITUACOES: Record<Situacao, string> = {
  agendada: "Agendada",
  cliente_respondeu: "Não vai sair: o cliente respondeu antes",
  cancelada: "Cancelada",
  enviada: "Enviada",
  sequencia_iniciada: "Sequência iniciada",
  nao_enviada: "Não enviada",
  em_envio: "Enviando",
  sem_confirmacao: "Sem confirmação de envio",
};
const MOTIVOS = {
  lead_respondeu: "o cliente respondeu antes do horário",
  cancelada_pela_equipe: "cancelada pela equipe",
  reprogramada: "reprogramada",
  escolha_indisponivel: "o modelo ou a sequência mudou ou ficou indisponível",
  destino_mudou: "o destino da conversa mudou",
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
  return {
    texto: "",
    data,
    hora,
    chave: randomId(),
    substituirId: null as string | null,
    tipo: "texto" as TipoDeAgendamento,
    referencia: "",
    valores: {} as Record<string, string>,
  };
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

  const rota = `/api/v1/conversations/${conversationId}/c01-agendadas`;
  const opcoes = useQuery({
    queryKey: [...chave, "opcoes"],
    queryFn: () =>
      apiClient.get<{ data: OpcoesAgendamento }>(`${rota}?opcoes=1`).then((r) => r.data),
    enabled: aberto && form.tipo !== "texto",
  });
  const modelos = opcoes.data?.modelos ?? [];
  const sequencias = opcoes.data?.sequencias ?? [];
  const selecionado =
    form.tipo === "modelo" && modelos.find((m) => referenciaModelo(m) === form.referencia);
  const modelo = selecionado ? prepararModelo(selecionado, form.valores) : null;
  const sequencia =
    form.tipo === "sequencia" && sequencias.find((f) => referenciaSequencia(f) === form.referencia);

  const destino = lista.data?.destino;
  const telefone = destino?.telefone;
  let conteudo: ConteudoDoAgendamento | null = null;
  if (form.tipo === "texto" && form.texto.trim()) conteudo = { texto: form.texto };
  if (modelo?.completo && telefone?.trim())
    conteudo = { escolha: modelo.escolha, destino_confirmado: telefone };
  if (sequencia && telefone?.trim()) {
    const { pointer_id, version_id, nome } = sequencia;
    conteudo = {
      escolha: { tipo: "sequencia", pointer_id, version_id, nome },
      destino_confirmado: telefone,
    };
  }

  const agendar = useMutation({
    mutationFn: (pedido: ConteudoDoAgendamento) =>
      apiClient.post(rota, {
        ...pedido,
        data: form.data,
        hora: form.hora,
        chave: form.chave,
        substituir_id: form.substituirId,
      }),
    onError: (err) => {
      showApiError(err);
      if (form.tipo !== "texto") void qc.invalidateQueries({ queryKey: chave });
    },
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
  const podeAgendar =
    !!lista.data &&
    !lista.isError &&
    !!conteudo &&
    (form.tipo === "texto" || !opcoes.isError) &&
    !!form.data &&
    !!form.hora &&
    !agendar.isPending;
  const estiloSeletor =
    "block min-h-9 max-w-full w-full rounded-md border border-input bg-background px-2 text-sm";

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
          {lista.isError && (
            <div role="alert">
              {t("Não foi possível carregar os agendamentos.")}{" "}
              <Button size="sm" variant="ghost" onClick={() => void lista.refetch()}>
                {t("Tentar novamente")}
              </Button>
            </div>
          )}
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
                          onClick={() => {
                            const escolha = i.escolha;
                            setForm({
                              ...formularioVazio(),
                              texto: escolha && escolha.tipo !== "texto" ? "" : i.texto,
                              data,
                              hora,
                              substituirId: i.id,
                              tipo: escolha?.tipo ?? "texto",
                              referencia:
                                escolha?.tipo === "modelo"
                                  ? referenciaModelo(escolha)
                                  : escolha?.tipo === "sequencia"
                                    ? referenciaSequencia(escolha)
                                    : "",
                              valores: escolha?.tipo === "modelo" ? escolha.valores : {},
                            });
                          }}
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
          {lista.data && (!marcada || form.substituirId) && (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (podeAgendar && conteudo) agendar.mutate(conteudo);
              }}
            >
              <fieldset className="space-y-2" disabled={agendar.isPending}>
                <label className="block space-y-1 text-xs">
                  <span>{t("Tipo de agendamento")}</span>
                  <select
                    className={estiloSeletor}
                    value={form.tipo}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        tipo: e.target.value as TipoDeAgendamento,
                        referencia: "",
                        valores: {},
                      })
                    }
                  >
                    <option value="texto">{t("Texto")}</option>
                    <option value="modelo">{t("Modelo de reabertura")}</option>
                    <option value="sequencia">{t("Sequência")}</option>
                  </select>
                </label>
                {form.tipo === "texto" && (
                  <Textarea
                    aria-label={t("Texto da mensagem")}
                    placeholder={t("O texto sai exatamente como você escrever.")}
                    value={form.texto}
                    maxLength={4096}
                    rows={3}
                    onChange={(e) => setForm({ ...form, texto: e.target.value })}
                  />
                )}
                {form.tipo !== "texto" &&
                  (opcoes.isError ? (
                    <div role="alert" className="text-sm">
                      {t("Não foi possível carregar as opções.")}{" "}
                      <Button
                        size="sm"
                        type="button"
                        variant="ghost"
                        onClick={() => void opcoes.refetch()}
                      >
                        {t("Tentar novamente")}
                      </Button>
                    </div>
                  ) : opcoes.isLoading ? (
                    <p role="status">{t("Carregando…")}</p>
                  ) : (
                    <label className="block space-y-1 text-xs">
                      <span>
                        {form.tipo === "modelo" ? t("Modelo aprovado") : t("Sequência publicada")}
                      </span>
                      <select
                        className={estiloSeletor}
                        value={selecionado || sequencia ? form.referencia : ""}
                        onChange={(e) =>
                          setForm({ ...form, referencia: e.target.value, valores: {} })
                        }
                      >
                        <option value="">
                          {form.tipo === "modelo" && !modelos.length
                            ? t("Nenhum modelo aprovado neste canal")
                            : form.tipo === "sequencia" && !sequencias.length
                              ? t("Nenhuma sequência disponível")
                              : t("Selecione uma opção")}
                        </option>
                        {form.tipo === "modelo"
                          ? modelos.map((m) => (
                              <option key={referenciaModelo(m)} value={referenciaModelo(m)}>
                                {m.nome} · {m.idioma}
                              </option>
                            ))
                          : sequencias.map((f) => (
                              <option key={referenciaSequencia(f)} value={referenciaSequencia(f)}>
                                {f.nome}
                              </option>
                            ))}
                      </select>
                    </label>
                  ))}
                {form.referencia &&
                  !opcoes.isLoading &&
                  !opcoes.isError &&
                  !selecionado &&
                  !sequencia && (
                    <p role="status" className="text-xs text-muted-foreground">
                      {t("A opção anterior mudou. Escolha uma versão disponível.")}
                    </p>
                  )}
                {modelo && (
                  <CamposModeloAgendado
                    modelo={modelo}
                    valores={form.valores}
                    onChange={(valores) => setForm({ ...form, valores })}
                  />
                )}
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
                {((form.tipo === "texto" && form.texto.trim()) || modelo || sequencia) && (
                  <div className="space-y-1 rounded-md bg-muted p-2 text-xs">
                    <p>
                      {t("Prévia")}: {dataBr(form.data)} {form.hora} ({t("Brasília")})
                      {destino &&
                        ` · ${t("para")} ${[destino.nome, destino.telefone].filter(Boolean).join(" ")}`}
                    </p>
                    {form.tipo !== "texto" && !telefone?.trim() && (
                      <p role="alert">
                        {t("Esta conversa não tem um telefone para confirmar o agendamento.")}
                      </p>
                    )}
                    {form.tipo === "texto" && (
                      <p className="break-words whitespace-pre-wrap">{form.texto}</p>
                    )}
                    {sequencia && (
                      <p>
                        {sequencia.nome} · {t("A sequência começa no horário marcado.")}{" "}
                        {t("O primeiro envio depende das regras da sequência e do canal.")}
                      </p>
                    )}
                    <p>
                      {form.tipo === "sequencia"
                        ? t("Se o cliente responder antes, a sequência não começa.")
                        : t("Se o cliente escrever antes desse horário, a mensagem não sai.")}
                    </p>
                  </div>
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
              </fieldset>
            </form>
          )}
        </section>
        {children}
      </div>
    </details>
  );
}
