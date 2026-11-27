import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Inbox montada com duas conversas fictícias para verificar navegação e resposta. */
const { ORG, CONV_A, CONV_B, linha } = vi.hoisted(() => {
  const ORG = "00000000-0000-4000-8000-0000000039aa";
  const CONV_A = "00000000-0000-4000-8000-0000000039a1";
  const CONV_B = "00000000-0000-4000-8000-0000000039b1";
  const linha = (id: string, etapa: string | null) => ({
    id,
    organization_id: ORG,
    contact_id: `${id.slice(0, -2)}c1`,
    status: "open",
    tags: [],
    assigned_to_user_id: "u-1",
    respostas: [{ sent_at: "2026-11-24T13:00:00.000Z" }],
    last_inbound_at: "2026-11-24T12:00:00.000Z",
    contacts: { id: `${id.slice(0, -2)}c1`, display_name: id, name: null, phone_number: "+5511900000000", tags: [] },
    c01_quadro: {
      etapa, fechado: false, etiquetas_do_negocio: [], retornos: [], acompanhamento: false, acompanhamento_de_pagamento: false,
    },
  });
  return { ORG, CONV_A, CONV_B, linha };
});

const get = vi.fn(async (bruta?: string): Promise<unknown> => {
  const url = bruta ?? "";
  if (url.startsWith("/api/v1/conversations?")) return new Promise(() => {});
  if (url === "/api/v1/ai/automatico-ativo") return { data: { ativo: false } };
  return { data: [] };
});

vi.mock("@/lib/api/client", () => ({ apiClient: { get: (url: string) => get(url) } }));
const LISTA = {
  data: { pages: [{ data: [linha(CONV_A, "Em negociação"), linha(CONV_B, "Novo")] }] },
  realtimeStatus: "ok",
  isPending: false,
  isError: false,
  hasNextPage: false,
};
vi.mock("@/hooks/inbox/useConversationsRealtime", () => ({ useConversationsRealtime: () => LISTA }));
vi.mock("@/components/feedback/ApiErrorToast", () => ({ showApiError: vi.fn() }));
vi.mock("@/lib/supabase/browser", () => ({
  prepareRealtimeAuthentication: vi.fn().mockResolvedValue(undefined),
  createClient: () => ({
    channel: () => ({ on: () => ({ subscribe: () => ({}) }), subscribe: () => ({}) }),
    removeChannel: () => {},
  }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/app/inbox",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/hooks/auth/AuthProvider", () => ({
  useAuth: () => ({ user: { id: "u-1", role: "admin" }, activeOrg: { orgId: ORG } }),
  usePermission: () => true,
}));
vi.mock("@/hooks/inbox/useMarkAsRead", () => ({ useMarkAsRead: () => undefined }));
vi.mock("@/hooks/inbox/useClaimConversation", () => ({
  useClaimConversation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/inbox/useCloseConversation", () => ({
  useCloseConversation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/components/inbox/CRMSidePanel", () => ({ CRMSidePanel: () => null }));
vi.mock("@/components/inbox/ConversationList", () => ({
  ConversationList: () => <div data-testid="lista" />,
}));
vi.mock("@/components/inbox/InboxFilters", () => ({ InboxFilters: () => null }));
vi.mock("@/components/inbox/ChatThread", () => ({ ChatThread: () => null }));
vi.mock("@/components/inbox/Composer", () => ({
  Composer: ({ conversationId }: { conversationId: string }) => <div data-testid="composer" data-conversa={conversationId} />,
}));
vi.mock("@/components/inbox/ConversationHeader", () => ({ ConversationHeader: () => null }));
vi.mock("@/components/inbox/RetentionNotice", () => ({ RetentionNotice: () => null }));
vi.mock("@/components/inbox/InboxKeyboardShortcuts", () => ({ InboxKeyboardShortcuts: () => null }));
vi.mock("@/components/inbox/ShortcutsHelpDialog", () => ({ ShortcutsHelpDialog: () => null }));
vi.mock("@/components/inbox/JanelaFechadaAviso", () => ({ JanelaFechadaAviso: () => null }));

import { InboxLayout } from "@/components/inbox/InboxLayout";

function montar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <InboxLayout />
    </QueryClientProvider>,
  );
}

describe("C01 — quadro lado a lado na Inbox (c01.39)", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/app/inbox");
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
  });

  it("modo lista: a lista de sempre, sem quadro largo", () => {
    montar();
    expect(screen.getByTestId("lista")).toBeInTheDocument();
    expect(screen.queryByTestId("quadro-lado-a-lado")).toBeNull();
    expect(screen.queryByRole("button", { name: "Voltar ao quadro" })).toBeNull();
  });

  it("computador: alterna a conversa ao lado pelo mesmo quadro e conserva a rolagem", async () => {
    montar();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    const quadro = screen.getByTestId("quadro-lado-a-lado");
    const colunas = within(quadro).getByRole("group", { name: "Colunas do quadro" });
    colunas.scrollLeft = 280;
    expect(within(quadro).getAllByRole("region")).toHaveLength(8);
    expect(screen.queryByTestId("coluna-alerta")).toBeNull();
    for (const id of [CONV_A, CONV_B]) {
      const cartao = quadro.querySelector<HTMLButtonElement>(`[data-conversation-id="${id}"]`)!;
      expect(document.querySelectorAll(`[data-conversation-id="${id}"]`)).toHaveLength(1);
      fireEvent.click(cartao);
      await waitFor(() => expect(screen.getByTestId("composer")).toHaveAttribute("data-conversa", id));
      expect(window.location.search).toBe(`?id=${id}`);
      expect(screen.getByTestId("quadro-lado-a-lado")).toBe(quadro);
      expect(quadro).toBeVisible();
      expect(colunas.scrollLeft).toBe(280);
      expect(screen.getByRole("button", { name: "Ficha" })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: "Voltar ao quadro" }));
    await waitFor(() => expect(screen.queryByTestId("composer")).toBeNull());
    expect(window.location.search).toBe("");
    expect(screen.getByTestId("quadro-lado-a-lado")).toBe(quadro);
  });

  it("celular: volta para a coluna escolhida depois de abrir a conversa", async () => {
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });
    montar();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    expect(screen.queryByTestId("quadro-lado-a-lado")).toBeNull();
    const negociacao = screen.getByTestId("coluna-negociacao");
    fireEvent.click(negociacao);
    fireEvent.click(document.querySelector(`[data-conversation-id="${CONV_A}"]`)!);
    await waitFor(() => expect(screen.getByTestId("composer")).toHaveAttribute("data-conversa", CONV_A));
    fireEvent.click(screen.getByRole("button", { name: "Conversas" }));
    await waitFor(() => expect(screen.queryByTestId("composer")).toBeNull());
    expect(negociacao).toHaveAttribute("aria-pressed", "true");
  });
});
