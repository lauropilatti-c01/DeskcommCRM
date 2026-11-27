// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { C01AcompanhamentoConversa } from "./c01-acompanhamento-conversa";
import { apiClient } from "@/lib/api/client";

vi.mock("@/lib/api/client", () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));
vi.mock("@/components/feedback/ApiErrorToast", () => ({ showApiError: vi.fn() }));

const rota = "/api/v1/conversations/conversa/c01-agendadas";
const modelo = {
  nome: "retorno_curso",
  idioma: "pt_BR",
  contrato: "contrato",
  channel_session_id: "canal",
  parameter_format: "POSITIONAL",
  components: [
    { type: "BODY", text: "Olá, {{1}}!" },
    { type: "FOOTER", text: "Equipe comercial" },
  ],
};
const sequencia = { pointer_id: "fluxo", version_id: "versao", nome: "Contato inicial" };
const escolha = { tipo: "sequencia", ...sequencia };

const telefoneTeste = "+12025550123";
function respostas(itens: unknown[] = [], telefone: string | null = telefoneTeste) {
  vi.mocked(apiClient.get).mockImplementation(async (url) => ({
    data: url.endsWith("?opcoes=1")
      ? { modelos: [modelo], sequencias: [sequencia] }
      : { itens, destino: { nome: "Contato de teste", telefone } },
  }));
}
async function abrir() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <C01AcompanhamentoConversa conversationId="conversa" />
    </QueryClientProvider>,
  );
  await user.click(screen.getByText("Acompanhamento"));
  await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith(rota));
  return user;
}

describe("agendamento na Inbox", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    respostas();
  });
  it("mantém o pedido de texto antigo e mostra texto, destino e horário antes de confirmar", async () => {
    const user = await abrir();
    await user.type(
      screen.getByRole("textbox", { name: "Texto da mensagem" }),
      "Podemos falar agora?",
    );
    expect(screen.getByText(/Contato de teste/)).toBeInTheDocument();
    expect(screen.getByText("Podemos falar agora?", { selector: "p" })).toBeInTheDocument();
    expect(apiClient.post).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Agendar", exact: true }));
    await waitFor(() =>
      expect(apiClient.post).toHaveBeenCalledWith(
        rota,
        expect.objectContaining({ texto: "Podemos falar agora?" }),
      ),
    );
    expect(vi.mocked(apiClient.post).mock.calls[0]![1]).not.toHaveProperty("escolha");
    expect(vi.mocked(apiClient.post).mock.calls[0]![1]).not.toHaveProperty("destino_confirmado");
  });

  it("preenche a variável e usa o conteúdo exibido do modelo na confirmação", async () => {
    const user = await abrir();
    await user.selectOptions(screen.getByLabelText("Tipo de agendamento"), "modelo");
    const seletor = await screen.findByRole("combobox", { name: "Modelo aprovado" });
    await user.selectOptions(seletor, screen.getByRole("option", { name: /retorno_curso/ }));
    expect(screen.getByRole("button", { name: "Agendar", exact: true })).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: /corpo/ }), "Ana");
    expect(screen.getByText("Olá, Ana!")).toBeInTheDocument();
    expect(screen.getByText("Equipe comercial")).toBeInTheDocument();
    expect(screen.getByText(telefoneTeste, { exact: false })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Agendar", exact: true }));
    await waitFor(() =>
      expect(apiClient.post).toHaveBeenCalledWith(
        rota,
        expect.objectContaining({
          destino_confirmado: telefoneTeste,
          escolha: {
            tipo: "modelo",
            nome: modelo.nome,
            idioma: modelo.idioma,
            contrato: modelo.contrato,
            channel_session_id: modelo.channel_session_id,
            valores: { "1": "Ana" },
            conteudo: expect.stringContaining("Olá, Ana!"),
          },
        }),
      ),
    );
  });

  it("reprograma uma sequência preservando a versão e o vínculo com o agendamento anterior", async () => {
    respostas([
      {
        id: "anterior",
        para: "2030-01-11T17:00:00Z",
        texto: "Contato inicial",
        situacao: "agendada",
        escolha,
      },
    ]);
    const user = await abrir();
    await user.click(await screen.findByRole("button", { name: "Reprogramar" }));
    expect(await screen.findByDisplayValue("Contato inicial")).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Reprogramar" }).at(-1)!);
    await waitFor(() =>
      expect(apiClient.post).toHaveBeenCalledWith(
        rota,
        expect.objectContaining({
          escolha,
          substituir_id: "anterior",
          destino_confirmado: telefoneTeste,
        }),
      ),
    );
  });

  it("bloqueia a sequência sem telefone para confirmar na prévia", async () => {
    respostas([], null);
    const user = await abrir();
    await user.selectOptions(screen.getByLabelText("Tipo de agendamento"), "sequencia");
    await user.selectOptions(
      await screen.findByLabelText("Sequência publicada"),
      screen.getByRole("option", { name: sequencia.nome }),
    );
    expect(
      await screen.findByText("Esta conversa não tem um telefone para confirmar o agendamento."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Agendar" })).toBeDisabled();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it("uma versão retirada exige nova escolha explícita para reprogramar", async () => {
    respostas([
      {
        id: "anterior",
        para: "2030-01-11T17:00:00Z",
        texto: "Contato inicial",
        situacao: "agendada",
        escolha: { ...escolha, version_id: "aposentada" },
      },
    ]);
    const user = await abrir();
    await user.click(await screen.findByRole("button", { name: "Reprogramar" }));
    expect(
      await screen.findByText("A opção anterior mudou. Escolha uma versão disponível."),
    ).toBeInTheDocument();
    const confirmar = screen.getAllByRole("button", { name: "Reprogramar" }).at(-1)!;
    expect(confirmar).toBeDisabled();
    await user.selectOptions(
      screen.getByLabelText("Sequência publicada"),
      screen.getByRole("option", { name: sequencia.nome }),
    );
    expect(confirmar).toBeEnabled();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it("distingue o início de uma sequência de uma mensagem entregue", async () => {
    respostas([
      {
        id: "iniciada",
        para: "2030-01-11T17:00:00Z",
        texto: "Contato inicial",
        situacao: "sequencia_iniciada",
        escolha,
      },
    ]);
    await abrir();
    expect(await screen.findByText(/Sequência iniciada/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancelar" })).not.toBeInTheDocument();
  });

  it("impede agendar uma opção indisponível e ainda permite escrever texto", async () => {
    vi.mocked(apiClient.get).mockImplementation(async (url) => {
      if (url.endsWith("?opcoes=1")) throw new Error("indisponível");
      return { data: { itens: [], destino: { nome: "Contato de teste" } } };
    });
    const user = await abrir();
    await user.selectOptions(screen.getByLabelText("Tipo de agendamento"), "sequencia");
    expect(await screen.findByText("Não foi possível carregar as opções.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Agendar" })).toBeDisabled();
    await user.selectOptions(screen.getByLabelText("Tipo de agendamento"), "texto");
    await user.type(screen.getByLabelText("Texto da mensagem"), "Olá");
    expect(screen.getByRole("button", { name: "Agendar" })).toBeEnabled();
    expect(apiClient.post).not.toHaveBeenCalled();
  });
});
