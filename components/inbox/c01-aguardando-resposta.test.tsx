/**
 * C01 — o cartão da lista mostra "Aguardando nossa resposta" até alguém
 * responder ao cliente, e a etiqueta `aluno` posta na conversa aparece no
 * cartão (lib/inbox/c01-aguardando-resposta.ts).
 */
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PedidosDaIA } from "./PedidosDaIA";
import { ConversationListItem } from "./ConversationListItem";
import { conversaDeExemplo } from "./__fixtures__/conversa";

const { conversation, props } = conversaDeExemplo;

// Com dona, para a conversa não contar como do automático: assim o selo depende só das datas.
const comDona = {
  ...conversation,
  unread_count_for_assignee: 0,
  assigned_to_user_id: "user-1",
  assigned_to_user_name: "Ana",
  assignee_kind: "user",
} as typeof conversation;
const clienteEscreveuPorUltimo = { last_inbound_at: "2026-11-23T17:05:00.000Z", respostas: [{ sent_at: "2026-11-23T17:00:00.000Z" }] };
const respondemosPorUltimo = { last_inbound_at: "2026-11-23T17:00:00.000Z", respostas: [{ sent_at: "2026-11-23T17:05:00.000Z" }] };
const botaoDaLinha = (container: HTMLElement) => container.querySelector("[data-conversation-id]") as HTMLElement;

describe("C01 — Aguardando nossa resposta", () => {
  it("cliente escreveu e ninguém respondeu: o selo e o âmbar aparecem, mesmo com a conversa já lida", () => {
    const { container } = render(<ConversationListItem conversation={{ ...comDona, ...clienteEscreveuPorUltimo }} {...props} />);
    expect(screen.getByTestId("selo-aguardando-resposta")).toHaveTextContent("Aguardando nossa resposta");
    expect(botaoDaLinha(container).className).toContain("bg-amber-500/10");
  });

  it("respondemos depois do cliente: o selo some (mesma conversa, só as datas trocadas)", () => {
    render(<ConversationListItem conversation={{ ...comDona, ...respondemosPorUltimo }} {...props} />);
    expect(screen.queryByTestId("selo-aguardando-resposta")).toBeNull();
  });

  it("um pedido aberto da IA continua visível depois da resposta humana", () => {
    render(<ConversationListItem conversation={{ ...comDona, ...respondemosPorUltimo, pedidos: [{ id: "caso", title: "Ajuda" }] }} {...props} />);
    expect(screen.getByText("IA pediu ajuda")).toBeInTheDocument();
    expect(screen.queryByTestId("selo-aguardando-resposta")).toBeNull();
  });

  it("o cartão abre a conversa certa e dois pedidos apontam para seus próprios detalhes", () => {
    const pedidos = [{ id: "caso-a", title: "Primeira dúvida" }, { id: "caso-b", title: "Segunda dúvida" }];
    function CarteiraDeTeste() {
      const [selecionada, selecionar] = useState<string | null>(null);
      return (
        <>
          <ConversationListItem conversation={{ ...comDona, pedidos }} {...props} onSelect={selecionar} />
          {selecionada === comDona.id && <PedidosDaIA pedidos={pedidos} />}
        </>
      );
    }
    const { container } = render(<CarteiraDeTeste />);
    expect(screen.queryByText("Pedidos da IA (2)")).toBeNull();
    fireEvent.click(botaoDaLinha(container));
    fireEvent.click(screen.getByText("Pedidos da IA (2)"));
    for (const pedido of pedidos) {
      const link = screen.getByRole("link", { name: pedido.title });
      expect(link).toHaveAttribute("href", "/app/ai/cases?caso=" + pedido.id);
      expect(link).toHaveAttribute("target", "_blank");
    }
  });

  it("outra saída mais recente não apaga a pendência sem resposta humana", () => {
    render(<ConversationListItem conversation={{ ...comDona, ...clienteEscreveuPorUltimo, last_outbound_at: "2026-11-23T18:00:00Z" }} {...props} />);
    expect(screen.getByTestId("selo-aguardando-resposta")).toBeInTheDocument();
  });

  it("na fila (a Marina passou e ninguém pegou), o cliente que escreveu também aparece", () => {
    render(
      <ConversationListItem
        conversation={{ ...conversation, ...clienteEscreveuPorUltimo, contacts: { ...conversation.contacts!, force_human: true } }}
        {...props}
      />,
    );
    expect(screen.getByTestId("selo-aguardando-resposta")).toBeInTheDocument();
  });

  it("conversa encerrada não mostra o selo", () => {
    render(<ConversationListItem conversation={{ ...comDona, ...clienteEscreveuPorUltimo, status: "closed" }} {...props} />);
    expect(screen.queryByTestId("selo-aguardando-resposta")).toBeNull();
  });

  it("contato bloqueado (pediu para sair) não mostra o selo", () => {
    render(
      <ConversationListItem
        conversation={{ ...comDona, ...clienteEscreveuPorUltimo, contacts: { ...conversation.contacts!, is_blocked: true } }}
        {...props}
      />,
    );
    expect(screen.queryByTestId("selo-aguardando-resposta")).toBeNull();
  });

  it("linha aberta: o selo fica, o âmbar não pinta por cima da seleção", () => {
    const { container } = render(
      <ConversationListItem conversation={{ ...comDona, ...clienteEscreveuPorUltimo }} {...props} isSelected />,
    );
    expect(screen.getByTestId("selo-aguardando-resposta")).toBeInTheDocument();
    expect(botaoDaLinha(container).className).not.toContain("bg-amber-500/10");
  });
});

describe("C01 — há quanto tempo aguarda (c01.39)", () => {
  afterEach(() => vi.useRealTimers());
  const agora = (iso: string) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
  };

  it("conta desde awaiting_since, a mensagem mais antiga ainda sem resposta", () => {
    agora("2026-11-23T17:30:00.000Z");
    render(<ConversationListItem conversation={{ ...comDona, ...clienteEscreveuPorUltimo, awaiting_since: "2026-11-23T17:05:00.000Z" }} {...props} />);
    expect(screen.getByTestId("selo-aguardando-resposta")).toHaveTextContent("Aguardando nossa resposta");
    expect(screen.getByTestId("selo-tempo-de-espera")).toHaveTextContent("há 25 min");
  });

  it("sem awaiting_since, conta desde a última mensagem do cliente", () => {
    agora("2026-11-23T17:15:00.000Z");
    render(<ConversationListItem conversation={{ ...comDona, ...clienteEscreveuPorUltimo, awaiting_since: null }} {...props} />);
    expect(screen.getByTestId("selo-tempo-de-espera")).toHaveTextContent("há 10 min");
  });

  it("sem pendência, sem tempo de espera", () => {
    agora("2026-11-23T17:15:00.000Z");
    render(<ConversationListItem conversation={{ ...comDona, ...respondemosPorUltimo }} {...props} />);
    expect(screen.queryByTestId("selo-tempo-de-espera")).toBeNull();
  });
});

describe("C01 — etiqueta aluno no cartão", () => {
  it("etiqueta posta na conversa aparece, na frente das do contato", () => {
    render(
      <ConversationListItem
        conversation={{
          ...conversation,
          tags: ["aluno"],
          contacts: { ...conversation.contacts!, tags: ["petrobras", "formulario"] },
        }}
        {...props}
      />,
    );
    expect(screen.getByText("aluno")).toBeInTheDocument();
    expect(screen.getByText("petrobras")).toBeInTheDocument();
    expect(screen.queryByText("formulario")).toBeNull();
    expect(screen.getByText("+1")).toBeInTheDocument();
  });
});
