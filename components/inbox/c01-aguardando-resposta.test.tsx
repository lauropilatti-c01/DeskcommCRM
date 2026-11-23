/**
 * C01 — o cartão da lista mostra "Aguardando nossa resposta" até alguém
 * responder ao cliente, e a etiqueta `aluno` posta na conversa aparece no
 * cartão (lib/inbox/c01-aguardando-resposta.ts).
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ConversationListItem } from "./ConversationListItem";
import { conversaDeExemplo } from "./__fixtures__/conversa";

const { conversation, props } = conversaDeExemplo;

describe("C01 — Aguardando nossa resposta", () => {
  it("cliente escreveu e ninguém respondeu: o selo aparece, mesmo com a conversa já lida", () => {
    render(
      <ConversationListItem
        conversation={{
          ...conversation,
          unread_count_for_assignee: 0,
          assigned_to_user_id: "user-1",
          assigned_to_user_name: "Ana",
          assignee_kind: "user",
          last_inbound_at: "2026-11-23T17:05:00.000Z",
          last_outbound_at: "2026-11-23T17:00:00.000Z",
        }}
        {...props}
      />,
    );
    expect(screen.getByTestId("selo-aguardando-resposta")).toHaveTextContent("Aguardando nossa resposta");
  });

  it("respondemos depois do cliente: o selo some", () => {
    render(
      <ConversationListItem
        conversation={{
          ...conversation,
          last_inbound_at: "2026-11-23T17:00:00.000Z",
          last_outbound_at: "2026-11-23T17:05:00.000Z",
        }}
        {...props}
      />,
    );
    expect(screen.queryByTestId("selo-aguardando-resposta")).toBeNull();
  });

  it("conversa encerrada não mostra o selo", () => {
    render(<ConversationListItem conversation={{ ...conversation, status: "closed" }} {...props} />);
    expect(screen.queryByTestId("selo-aguardando-resposta")).toBeNull();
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
