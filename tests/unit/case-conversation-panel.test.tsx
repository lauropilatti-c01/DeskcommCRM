import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/lib/types/messaging";

const query = vi.hoisted(() => ({ value: {} as Record<string, unknown>, call: vi.fn() }));
vi.mock("@/hooks/inbox/useMessagesRealtime", () => ({
  useMessagesRealtime: (id: string) => {
    query.call(id);
    return query.value;
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
import { ContactCard } from "@/components/inbox/media/ContactCard";
import { CaseConversationPanel } from "@/app/app/ai/cases/_components/CaseConversationPanel";

const message = (id: string, body: string, time: string): Message =>
  ({
    id,
    body,
    sent_at: time,
    direction: "inbound",
    type: "text",
    status: "received",
    metadata: {},
    reply_to_message_id: null,
  }) as unknown as Message;

beforeEach(() => {
  query.call.mockReset();
  query.value = {
    data: {
      pages: [{ data: [message("m1", "Preciso confirmar o acesso", "2026-11-14T12:00:00Z")] }],
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
    hasNextPage: false,
  };
});

describe("contexto do caso somente leitura", () => {
  it("renderiza a mensagem real, sem ações de escrita, e usa a conversa recebida", () => {
    render(<CaseConversationPanel conversationId="conversa-permitida" />);
    expect(query.call).toHaveBeenCalledWith("conversa-permitida");
    expect(screen.getByText("Preciso confirmar o acesso")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /assumir|enviar|editar|apagar|responder/i }),
    ).not.toBeInTheDocument();
  });
  it("oferece imagem e documento pelas rotas autenticadas do Inbox", () => {
    const image = {
      ...message("foto", "Tela enviada", "2026-11-14T12:00:00Z"),
      type: "image",
      media_storage_path: "fixture/foto.png",
    };
    const document = {
      ...message("arquivo", "Anexo", "2026-11-14T12:01:00Z"),
      type: "document",
      media_storage_path: "fixture/anexo.pdf",
      media_mime: "application/pdf",
      media_size_bytes: 1024,
    };
    query.value.data = { pages: [{ data: [image, document] }] };
    render(<CaseConversationPanel conversationId="conv" />);
    expect(screen.getByAltText("Imagem recebida")).toHaveAttribute(
      "src",
      "/api/v1/messages/foto/media",
    );
    expect(screen.getByRole("link", { name: /Baixar/ })).toHaveAttribute(
      "href",
      "/api/v1/messages/arquivo/media",
    );
    expect(
      screen.queryByRole("button", { name: /enviar|editar|apagar|responder/i }),
    ).not.toBeInTheDocument();
  });
  it("contato compartilhado não cria nem abre conversa no contexto somente leitura", () => {
    const contact = {
      ...message(
        "contato",
        "BEGIN:VCARD\nFN:Contato fictício\nTEL:+5500000000000\nEND:VCARD",
        "2026-11-14T12:00:00Z",
      ),
      type: "contact",
    };
    query.value.data = { pages: [{ data: [contact] }] };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(<CaseConversationPanel conversationId="conv" />);
    const card = screen.getByRole("button", { name: /Contato fictício/ });
    expect(card).toBeDisabled();
    fireEvent.click(card);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it("cartão do Inbox mantém abertura no uso normal, sem readOnly", () => {
    const contact = {
      ...message(
        "contato",
        "BEGIN:VCARD\nFN:Contato fictício\nTEL:+5500000000000\nEND:VCARD",
        "2026-11-14T12:00:00Z",
      ),
      type: "contact",
    };
    render(<ContactCard message={contact} />);
    expect(screen.getByRole("button", { name: /Contato fictício/ })).toBeEnabled();
  });
  it("não exibe cache após erro de acesso e permite reconferir", () => {
    query.value.isError = true;
    render(<CaseConversationPanel conversationId="sem-acesso" />);
    expect(screen.queryByText("Preciso confirmar o acesso")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Confira seu acesso");
    fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(query.value.refetch).toHaveBeenCalledOnce();
  });
  it("pagina para trás sem duplicar mensagem entre páginas", () => {
    const newer = message("m2", "Recebi", "2026-11-14T12:01:00Z");
    const older = message("m1", "Preciso confirmar o acesso", "2026-11-14T12:00:00Z");
    query.value.data = { pages: [{ data: [newer, older] }, { data: [older] }] };
    query.value.hasNextPage = true;
    query.value.fetchNextPage = vi.fn();
    render(<CaseConversationPanel conversationId="conv" />);
    expect(screen.getAllByText("Preciso confirmar o acesso")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Carregar mensagens anteriores" }));
    expect(query.value.fetchNextPage).toHaveBeenCalledOnce();
  });
});
