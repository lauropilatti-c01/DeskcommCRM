/**
 * C01 — Lista ou Quadro na Inbox (`c01-QuadroDaInbox.tsx`). Dados fictícios.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SinaisDoNegocio } from "@/lib/inbox/c01-quadro";

import { conversaDeExemplo } from "./__fixtures__/conversa";
import { C01ListaOuQuadro, C01QuadroLadoALado } from "./c01-QuadroDaInbox";

vi.mock("@/hooks/ai/useAutomaticoAtivo", () => ({ useAutomaticoAtivo: () => ({ data: false }) }));
vi.mock("@/hooks/channels/useChannelSessions", () => ({ useChannelSessions: () => ({ data: [] }) }));
const propsDaLista = vi.hoisted(() => ({ ultima: null as Record<string, unknown> | null }));
vi.mock("@/components/inbox/ConversationList", () => ({
  ConversationList: (p: Record<string, unknown>) => {
    propsDaLista.ultima = p;
    return <div data-testid="lista" />;
  },
}));

const sinais = (o: Partial<SinaisDoNegocio>): SinaisDoNegocio => ({
  etapa: null, fechado: false, etiquetas_do_negocio: [], retornos: [], acompanhamento: false, acompanhamento_de_pagamento: false, ...o,
});
// Já respondida pela dona: só acende o alerta quem o teste quiser.
const conv = (id: string, nome: string, c01: Partial<SinaisDoNegocio>, extra: object = {}) => ({
  ...conversaDeExemplo.conversation,
  id,
  contacts: { ...conversaDeExemplo.conversation.contacts!, display_name: nome, name: nome },
  assigned_to_user_id: "u1",
  last_inbound_at: "2026-11-24T12:00:00.000Z",
  respostas: [{ sent_at: "2026-11-24T13:00:00.000Z" }],
  c01_quadro: sinais(c01),
  ...extra,
});

const pagina1 = [
  conv("c-alerta", "Ana", { etapa: "Em negociação" }, { last_inbound_at: "2026-11-24T13:30:00.000Z" }),
  conv("c-negocia", "Bia", { etapa: "Em negociação", retornos: ["2026-11-24T20:10:00.000Z"] }),
];
const pagina2 = [
  conv("c-negocia", "Bia", { etapa: "Em negociação", retornos: ["2026-11-24T20:10:00.000Z"] }),
  conv("c-agendado", "Caio", { etapa: "Em negociação", retornos: ["2026-11-25T13:00:00.000Z"] }),
  conv("c-ganho", "Duda", { etapa: "Ganho", fechado: true }),
];

function consulta() {
  return {
    data: { pages: [{ data: pagina1 }, { data: pagina2 }] },
    isPending: false,
    isError: false,
    hasNextPage: true,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  };
}

function montar(selectedId: string | null = null, q = consulta(), onSelect = vi.fn()) {
  const props = { listQuery: q as never, filters: {}, selectedId, onSelect };
  const r = render(<C01ListaOuQuadro {...props} />);
  return { ...r, q, onSelect, props };
}

describe("C01 — quadro na Inbox", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-24T14:00:00.000Z")); // 11h em Brasília
  });
  afterEach(() => vi.useRealTimers());

  it("começa na lista; o quadro mostra as colunas com contagem em texto, sem repetir conversa", () => {
    montar();
    expect(screen.getByTestId("lista")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    expect(screen.queryByTestId("lista")).toBeNull();
    const abas = within(screen.getByRole("group", { name: "Colunas do quadro" })).getAllByRole("button").map((a) => a.textContent);
    expect(abas).toEqual([
      "Alerta1", "Abordagem0", "Apresentação0", "Negociação1", "Aguardando Pagamento0", "Follow-up0", "Agendado1", "Sem etapa0",
    ]);
    expect(screen.getByTestId("contagem-do-quadro")).toHaveTextContent("Carregadas: 4 · Fora do quadro (Ganho ou Perdido): 1");
  });

  it("o clique no cartão abre a conversa certa pelo id", () => {
    const { container, onSelect } = montar();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    const cartao = container.querySelector('[data-conversation-id="c-alerta"]') as HTMLElement;
    expect(cartao).toHaveTextContent("Ana");
    expect(cartao).toHaveTextContent("Etapa: Em negociação");
    fireEvent.click(cartao);
    expect(onSelect).toHaveBeenCalledWith("c-alerta");
  });

  it("casos da Pri: mais tarde no mesmo dia fica em Negociação com o horário; outro dia vai para Agendado", () => {
    const { container } = montar();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    fireEvent.click(screen.getByTestId("coluna-negociacao"));
    expect(within(screen.getByRole("region", { name: "Negociação" })).getByTestId("rodape-do-cartao")).toHaveTextContent(
      "Etapa: Em negociação · Retorno hoje às 17:10",
    );
    fireEvent.click(screen.getByTestId("coluna-agendado"));
    expect(container.querySelector('[data-conversation-id="c-agendado"]')).toHaveTextContent("Retorno em 25/11 às 10:00");
    expect(container.querySelector('[data-conversation-id="c-ganho"]')).toBeNull();
  });

  it("o rodapé diz a hora da última mensagem do cliente, não a da nossa resposta mais nova (c01.39)", () => {
    const q = consulta();
    q.data.pages = [
      { data: [pagina1[1]!, conv("c-ontem", "Eva", { etapa: "Em negociação" }, { last_inbound_at: "2026-11-23T21:15:00.000Z" })] },
    ];
    const { container } = montar(null, q);
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    fireEvent.click(screen.getByTestId("coluna-negociacao"));
    const rodape = (id: string) => within(container.querySelector(`[data-conversation-id="${id}"]`) as HTMLElement).getByTestId("rodape-do-cartao");
    // Cliente às 09:00 de Brasília, nossa resposta às 10:00: vale a do cliente.
    expect(rodape("c-negocia")).toHaveTextContent("Retorno hoje às 17:10 · Cliente: 09:00");
    expect(rodape("c-negocia")).not.toHaveTextContent("10:00");
    expect(rodape("c-ontem")).toHaveTextContent("Etapa: Em negociação · Cliente: 23/11 18:15");
  });

  it("ao abrir uma conversa e voltar, a coluna escolhida se mantém", () => {
    const { rerender, props } = montar();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    fireEvent.click(screen.getByTestId("coluna-agendado"));
    rerender(<C01ListaOuQuadro {...props} selectedId="c-agendado" />);
    rerender(<C01ListaOuQuadro {...props} selectedId={null} />);
    expect(screen.getByTestId("coluna-agendado")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Quadro" })).toHaveAttribute("aria-pressed", "true");
  });

  it("Carregar mais pede a próxima página da mesma consulta", () => {
    const { q } = montar();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    fireEvent.click(screen.getByRole("button", { name: "Carregar mais" }));
    expect(q.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it("sem os sinais do servidor, avisa em vez de fingir que não há etapa", () => {
    const q = consulta();
    q.data.pages = [{ data: pagina1.map(({ c01_quadro: _, ...c }) => c) as typeof pagina1 }];
    montar(null, q);
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    expect(screen.getByText("Etapas indisponíveis agora: as conversas aparecem em Sem etapa.")).toBeInTheDocument();
  });
});

describe("C01 — quadro lado a lado no computador (c01.39)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-24T14:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("as oito colunas lado a lado, cada uma com o que está carregado nela; só do md para cima", () => {
    render(<C01QuadroLadoALado listQuery={consulta() as never} selectedId={null} onSelect={vi.fn()} />);
    const quadro = screen.getByTestId("quadro-lado-a-lado");
    expect(quadro.className).toContain("hidden");
    expect(quadro.className).toContain("md:flex");
    const colunas = within(quadro).getAllByRole("region");
    expect(colunas.map((c) => c.getAttribute("aria-label"))).toEqual([
      "Alerta", "Abordagem", "Apresentação", "Negociação", "Aguardando Pagamento", "Follow-up", "Agendado", "Sem etapa",
    ]);
    expect(within(screen.getByTestId("coluna-larga-alerta")).getByRole("heading")).toHaveTextContent("1 carregada");
    expect(within(screen.getByTestId("coluna-larga-abordagem")).getByRole("heading")).toHaveTextContent("0 carregadas");
    expect(screen.getByTestId("contagem-do-quadro")).toHaveTextContent("Carregadas: 4 · Fora do quadro (Ganho ou Perdido): 1");
    expect(screen.getByRole("button", { name: "Carregar mais" })).toBeInTheDocument();
    // O seletor de uma coluna por vez é do celular: aqui não existe.
    expect(screen.queryByRole("group", { name: "Colunas do quadro" })).toBeNull();
  });

  it("o clique no cartão abre a conversa; com ela aberta, o quadro fica montado e invisível", () => {
    const onSelect = vi.fn();
    const { container, rerender } = render(
      <C01QuadroLadoALado listQuery={consulta() as never} selectedId={null} onSelect={onSelect} />,
    );
    fireEvent.click(container.querySelector('[data-conversation-id="c-agendado"]') as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith("c-agendado");
    const antes = screen.getByTestId("quadro-lado-a-lado");
    rerender(<C01QuadroLadoALado listQuery={consulta() as never} selectedId="c-agendado" onSelect={onSelect} />);
    expect(screen.getByTestId("quadro-lado-a-lado")).toBe(antes);
    expect(antes.className).toContain("invisible");
  });

  it("modo lista: a lista recebe as mesmas props de antes, sem nada do quadro", () => {
    const q = consulta();
    const onSelect = vi.fn();
    render(<C01ListaOuQuadro listQuery={q as never} filters={{}} selectedId={null} onSelect={onSelect} quadro={false} onQuadro={vi.fn()} />);
    expect(screen.getByTestId("lista")).toBeInTheDocument();
    expect(propsDaLista.ultima).toEqual({ listQuery: q, filters: {}, selectedId: null, onSelect });
  });

  it("controlado de fora: o botão Quadro avisa quem manda, e o celular segue com o seletor", () => {
    const onQuadro = vi.fn();
    const props = { listQuery: consulta() as never, filters: {}, selectedId: null, onSelect: vi.fn() };
    const { rerender } = render(<C01ListaOuQuadro {...props} quadro={false} onQuadro={onQuadro} />);
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    expect(onQuadro).toHaveBeenCalledWith(true);
    rerender(<C01ListaOuQuadro {...props} quadro onQuadro={onQuadro} />);
    expect(screen.getByRole("group", { name: "Colunas do quadro" })).toBeInTheDocument();
  });
});
