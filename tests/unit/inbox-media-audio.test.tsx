import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AudioPlayer } from "@/components/inbox/media/AudioPlayer";

beforeAll(() => {
  // jsdom não implementa playback — mocka o mínimo do HTMLMediaElement.
  Object.defineProperty(window.HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
  Object.defineProperty(window.HTMLMediaElement.prototype, "pause", {
    configurable: true,
    value: vi.fn(),
  });
});

describe("AudioPlayer", () => {
  it("renderiza com src do endpoint e controles", () => {
    render(<AudioPlayer messageId="m3" isOutbound={false} />);
    expect(screen.getByRole("button", { name: /reproduzir/i })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: /progresso/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /velocidade/i })).toHaveTextContent("1x");
  });

  it("alterna play/pause", () => {
    render(<AudioPlayer messageId="m3" isOutbound={false} />);
    const btn = screen.getByRole("button", { name: /reproduzir/i });
    fireEvent.click(btn);
    expect(screen.getByRole("button", { name: /pausar/i })).toBeInTheDocument();
  });

  it("cicla a velocidade 1x → 1.5x → 2x → 1x", () => {
    render(<AudioPlayer messageId="m3" isOutbound={false} />);
    const rate = screen.getByRole("button", { name: /velocidade/i });
    fireEvent.click(rate);
    expect(rate).toHaveTextContent("1.5x");
    fireEvent.click(rate);
    expect(rate).toHaveTextContent("2x");
    fireEvent.click(rate);
    expect(rate).toHaveTextContent("1x");
  });

  it("resiliente a duration Infinity (OGG stream): max=1 fallback, healing ao refinar", async () => {
    const { container } = render(<AudioPlayer messageId="m3" isOutbound={false} />);
    const input = screen.getByRole("slider");

    // Simula OGG report Infinity
    const audio = container.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audio, "duration", {
      configurable: true,
      value: Infinity,
    });
    act(() => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    // max deve ser fallback "1"
    await waitFor(() => expect(input).toHaveAttribute("max", "1"));

    // Refina para 42
    Object.defineProperty(audio, "duration", { value: 42 });
    act(() => {
      audio.dispatchEvent(new Event("durationchange"));
    });

    // max heals para "42"
    await waitFor(() => expect(input).toHaveAttribute("max", "42"));
  });

  it("erro ao carregar, mesmo com link novo, exibe MediaUnavailable", async () => {
    const { container } = render(<AudioPlayer messageId="m3" isOutbound={false} />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });
    // C01: a primeira falha pede link novo em vez de desistir.
    expect(audio.getAttribute("src")).toBe("/api/v1/messages/m3/media?v=1");
    expect(screen.queryByText(/mídia indisponível/i)).not.toBeInTheDocument();
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    await waitFor(() => expect(screen.getByText(/mídia indisponível/i)).toBeInTheDocument());
  });
});

/**
 * C01 (CRM-audio-corrompido, 11/11): o link assinado vale 1 h. Com a conversa
 * aberta há mais tempo, o Chrome pedia o resto do áudio com o link vencido e a
 * tela mostrava "Mídia indisponível".
 */
describe("AudioPlayer com o link vencido", () => {
  const T0 = 1_000_000;
  const MIN = 60_000;
  let agora = T0;
  beforeEach(() => {
    agora = T0;
    vi.spyOn(Date, "now").mockImplementation(() => agora);
    vi.mocked(window.HTMLMediaElement.prototype.play).mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  function montar() {
    const { container } = render(<AudioPlayer messageId="m3" isOutbound={false} />);
    return container.querySelector("audio") as HTMLAudioElement;
  }

  it("tocar com link de menos de 50 min usa o mesmo link", () => {
    const audio = montar();
    agora = T0 + 49 * MIN;
    fireEvent.click(screen.getByRole("button", { name: /reproduzir/i }));
    expect(audio.getAttribute("src")).toBe("/api/v1/messages/m3/media");
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it("tocar com link de mais de 50 min pede link novo e toca quando ele carrega", () => {
    const audio = montar();
    agora = T0 + 51 * MIN;
    fireEvent.click(screen.getByRole("button", { name: /reproduzir/i }));
    expect(audio.getAttribute("src")).toBe("/api/v1/messages/m3/media?v=1");
    expect(window.HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    act(() => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /pausar/i })).toBeInTheDocument();
  });

  it("travar com link velho pede link novo; com link recente, não", () => {
    const audio = montar();
    act(() => {
      audio.dispatchEvent(new Event("stalled"));
    });
    expect(audio.getAttribute("src")).toBe("/api/v1/messages/m3/media");
    agora = T0 + 51 * MIN;
    act(() => {
      audio.dispatchEvent(new Event("stalled"));
    });
    expect(audio.getAttribute("src")).toBe("/api/v1/messages/m3/media?v=1");
  });

  it("depois do link novo, um clique novo ganha outra tentativa", () => {
    const audio = montar();
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });
    fireEvent.click(screen.getByRole("button", { name: /reproduzir/i }));
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });
    expect(audio.getAttribute("src")).toBe("/api/v1/messages/m3/media?v=2");
    expect(screen.queryByText(/mídia indisponível/i)).not.toBeInTheDocument();
  });

  it("falha no meio da reprodução: link novo e volta a tocar", () => {
    const audio = montar();
    fireEvent.click(screen.getByRole("button", { name: /reproduzir/i }));
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });
    expect(audio.getAttribute("src")).toBe("/api/v1/messages/m3/media?v=1");
    act(() => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
  });

  it("nota interna (link de 60 s): tocar depois de 45 s pede link novo", () => {
    const { container } = render(
      <AudioPlayer messageId="n1" isOutbound={false} src="/api/v1/conversations/c1/notes/n1/media" />,
    );
    const audio = container.querySelector("audio") as HTMLAudioElement;
    agora = T0 + 46_000;
    fireEvent.click(screen.getByRole("button", { name: /reproduzir/i }));
    expect(audio.getAttribute("src")).toBe("/api/v1/conversations/c1/notes/n1/media?v=1");
  });

  it("nota interna usa a própria rota, com o parâmetro acrescentado", () => {
    const { container } = render(
      <AudioPlayer messageId="n1" isOutbound={false} src="/api/v1/conversations/c1/notes/n1/media" />,
    );
    const audio = container.querySelector("audio") as HTMLAudioElement;
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });
    expect(audio.getAttribute("src")).toBe("/api/v1/conversations/c1/notes/n1/media?v=1");
  });
});
