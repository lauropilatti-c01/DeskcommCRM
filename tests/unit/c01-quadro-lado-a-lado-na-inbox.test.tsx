import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * C01 (c01.39) — o quadro lado a lado dentro do InboxLayout montado de verdade.
 *
 * No modo lista nada muda (nem nasce o quadro largo). No modo quadro, o largo
 * ocupa a conversa e a ficha; o clique no cartão abre a conversa na mesma
 * página e "Voltar ao quadro" devolve o MESMO quadro, sem remontar (a rolagem
 * de cada coluna fica onde estava). Dados fictícios.
 */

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
  beforeEach(() => window.history.replaceState(null, "", "/app/inbox"));

  it("modo lista: a lista de sempre, sem quadro largo", () => {
    montar();
    expect(screen.getByTestId("lista")).toBeInTheDocument();
    expect(screen.queryByTestId("quadro-lado-a-lado")).toBeNull();
    expect(screen.queryByRole("button", { name: "Voltar ao quadro" })).toBeNull();
  });

  it("modo quadro: o largo cobre a conversa e a ficha; o cartão abre a conversa e a volta é ao mesmo quadro", async () => {
    montar();
    fireEvent.click(screen.getByRole("button", { name: "Quadro" }));
    const largo = screen.getByTestId("quadro-lado-a-lado");
    expect(largo.className).toContain("md:col-[2/-1]");
    expect(largo.className).not.toContain("invisible");
    // No celular continua o seletor de uma coluna por vez, na coluna da lista.
    expect(screen.getByRole("group", { name: "Colunas do quadro" })).toBeInTheDocument();

    const negociacao = within(largo).getByTestId("coluna-larga-negociacao");
    fireEvent.click(negociacao.querySelector(`[data-conversation-id="${CONV_A}"]`) as HTMLElement);
    await waitFor(() => expect(screen.getByTestId("composer")).toHaveAttribute("data-conversa", CONV_A));
    expect(window.location.search).toBe(`?id=${CONV_A}`);
    expect(screen.getByTestId("quadro-lado-a-lado")).toBe(largo);
    expect(largo.className).toContain("invisible");

    fireEvent.click(screen.getByRole("button", { name: "Voltar ao quadro" }));
    await waitFor(() => expect(screen.queryByTestId("composer")).toBeNull());
    expect(window.location.search).toBe("");
    expect(screen.getByTestId("quadro-lado-a-lado")).toBe(largo);
    expect(largo.className).not.toContain("invisible");
  });
});
