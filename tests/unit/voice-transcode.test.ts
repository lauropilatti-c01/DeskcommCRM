import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

/**
 * Nota de voz gravada no browser → o formato que o WhatsApp aceita.
 *
 * ─── O defeito, medido em produção ──────────────────────────────────────────
 *
 * O `MediaRecorder` do Chrome não sabe gravar `audio/ogg`: aceita o pedido, cai
 * no fallback `audio/webm;codecs=opus`, e o canal oficial recusa DEPOIS de
 * aceitar o envio —
 *
 *   131053 Media upload error — "Make sure the media URL is publicly
 *   accessible and in a supported format."
 *
 * A mensagem culpa a URL, e a URL estava certa: `webm` não está na lista de
 * formatos aceitos (MP3, OGG, AMR, AAC). O operador vê "falhou" numa nota de
 * voz que gravou normalmente.
 *
 * ─── O que estes casos prendem ──────────────────────────────────────────────
 *
 * Que a conversão aconteça só quando precisa, que ela não seja um caminho
 * frágil (falhar devolve o original, nunca derruba o upload), e que o mime
 * DEVOLVIDO seja o do arquivo guardado — devolver o original mandaria o canal
 * buscar um `webm` que já não existe, que é o mesmo defeito um passo adiante.
 */
import { extFromMime } from "@/lib/messaging/media/types";
import { validateOutboundMedia } from "@/lib/messaging/media/upload-validation";
import {
  VOICE_MIME,
  precisaTranscodificar,
  transcodificarNotaDeVoz,
} from "@/lib/messaging/media/voice-transcode";

const webm = { buffer: Buffer.from("webm-bytes"), mime: "audio/webm;codecs=opus" };

describe("quando precisa converter", () => {
  it("webm do browser precisa — é o que o Chrome grava", () => {
    expect(precisaTranscodificar("audio/webm;codecs=opus")).toBe(true);
    expect(precisaTranscodificar("audio/webm")).toBe(true);
  });

  it("ogg e mp4 também passam — a C01 recodifica toda gravação (CRM-audio-corrompido)", () => {
    // ogg do Firefox ou que já chegou ogg com o começo torto; mp4 do Safari.
    expect(precisaTranscodificar("audio/ogg;codecs=opus")).toBe(true);
    expect(precisaTranscodificar("audio/ogg")).toBe(true);
    expect(precisaTranscodificar("audio/mp4")).toBe(true);
  });

  it("mp3, aac e amr passam intactos — a plataforma os aceita", () => {
    for (const m of ["audio/mpeg", "audio/aac", "audio/amr"]) {
      expect(precisaTranscodificar(m)).toBe(false);
    }
  });

  it("imagem e documento não são assunto daqui", () => {
    expect(precisaTranscodificar("image/jpeg")).toBe(false);
    expect(precisaTranscodificar("application/pdf")).toBe(false);
  });
});

describe("a conversão", () => {
  it("devolve ogg quando dá certo", async () => {
    // Tipado com os args reais: o teste lê o 1º, e `async () => {}` o esconde.
    const run = vi.fn(async (_args: string[], _cwd: string) => {});
    // O dublê de ffmpeg não escreve arquivo, então o read falha e cai no
    // caminho de erro — que é justamente o próximo caso. Aqui o que importa é
    // que ffmpeg SEJA chamado com os argumentos certos.
    await transcodificarNotaDeVoz(webm, { run });
    expect(run).toHaveBeenCalled();
    const args = run.mock.calls[0]?.[0] ?? [];
    // C01: recodifica (libopus), não copia — a cópia herdava o começo torto do navegador.
    expect(args).toContain("libopus");
    expect(args).not.toContain("copy");
    expect(args).toContain("ogg");
  });

  it("NÃO chama ffmpeg quando não precisa — conversão à toa é custo puro", async () => {
    const run = vi.fn(async () => {});
    const r = await transcodificarNotaDeVoz(
      { buffer: Buffer.from("mp3"), mime: "audio/mpeg" },
      { run },
    );
    expect(run).not.toHaveBeenCalled();
    expect(r.convertido).toBe(false);
    expect(r.mime).toBe("audio/mpeg");
  });

  it("ffmpeg falhando devolve o ORIGINAL, não erro", async () => {
    // Um áudio que talvez não saia é melhor que um envio que morre antes de
    // tentar — e o canal que converte sozinho continua funcionando como sempre.
    const run = vi.fn(async () => {
      throw new Error("ffmpeg_exit_1");
    });
    const r = await transcodificarNotaDeVoz(webm, { run });
    expect(r.convertido).toBe(false);
    expect(r.buffer).toBe(webm.buffer);
    expect(r.mime).toBe(webm.mime);
  });

  it("arquivo grande demais passa intacto em vez de travar o upload", async () => {
    const run = vi.fn(async () => {});
    const grande = { buffer: Buffer.alloc(17 * 1024 * 1024), mime: "audio/webm" };
    const r = await transcodificarNotaDeVoz(grande, { run });
    expect(run).not.toHaveBeenCalled();
    expect(r.convertido).toBe(false);
  });

  it("o destino é o mime que a plataforma aceita — COM o codec", () => {
    // `base audio/ogg not supported` está na doc do canal oficial. Sem o
    // `codecs=opus` o Storage serve o Content-Type que a plataforma recusa, e o
    // 131053 volta — só que agora culpando um arquivo que está certo.
    expect(VOICE_MIME).toBe("audio/ogg;codecs=opus");
  });

  it("o mime de destino continua rendendo a extensão e a categoria certas", () => {
    // O `;codecs=opus` passa por dois pontos que cortam no `;`. Se um deles
    // deixar de cortar, o arquivo vira `.bin` no bucket ou perde a categoria
    // `audio` — e a nota de voz sai como documento.
    expect(extFromMime(VOICE_MIME)).toBe("ogg");
    expect(validateOutboundMedia(VOICE_MIME, 1024)).toEqual({ ok: true, kind: "audio" });
  });
});

describe("o elo que some sem barulho", () => {
  it("a rota de upload converte ANTES de guardar", () => {
    // Converter no envio faria a mesma gravação ser transcodificada por
    // destinatário, e deixaria guardado um formato que só um canal aceita.
    const fonte = readFileSync("app/api/v1/conversations/[id]/media/route.ts", "utf8");
    expect(fonte).toContain("transcodificarNotaDeVoz");
    expect(fonte).toMatch(/upload\(storagePath,\s*buffer,\s*\{\s*contentType:\s*mimeFinal/);
  });

  it("devolve o mime do arquivo GUARDADO, não o que chegou", () => {
    // Devolver o original mandaria o canal buscar um `webm` que já não existe —
    // o mesmo defeito, um passo adiante.
    const fonte = readFileSync("app/api/v1/conversations/[id]/media/route.ts", "utf8");
    expect(fonte).toMatch(/media_mime:\s*mimeFinal/);
    expect(fonte).toMatch(/media_size_bytes:\s*buffer\.length/);
  });

  it("C01: gravação que não converteu deixa aviso no log", () => {
    const fonte = readFileSync("app/api/v1/conversations/[id]/media/route.ts", "utf8");
    expect(fonte).toMatch(/precisaTranscodificar\(mime\) && !audio\.convertido/);
  });
});

/**
 * C01 (CRM-audio-corrompido, 11/11): as notas de voz de 07/11 e 11/11 saíram
 * começando em -48 amostras, sem pre-skip, e o WhatsApp do lead não tocou. As
 * duas amostras abaixo são sintéticas (voz do macOS, 2 s) e têm esse começo.
 * Passam pela função real, com o ffmpeg de verdade: sem a recodificação, o ogg
 * volta intacto (-0,001 s) e o caso falha.
 */
function temFfmpegComOpus(): boolean {
  const ffprobe = spawnSync("ffprobe", ["-version"]);
  const enc = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
  return ffprobe.status === 0 && enc.status === 0 && enc.stdout.includes("libopus");
}

function inicio(arquivo: string): number {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=start_time", "-of", "csv=p=0", arquivo],
    { encoding: "utf8" },
  );
  return Number(r.stdout.trim());
}

describe.skipIf(!temFfmpegComOpus())("com o ffmpeg de verdade: nota de voz começando antes do zero", () => {
  const dir = mkdtempSync(join(tmpdir(), "voz-teste-"));
  for (const [nome, mime] of [
    ["nota-voz-inicio-negativo.ogg", "audio/ogg;codecs=opus"],
    ["nota-voz-chrome.webm", "audio/webm;codecs=opus"],
  ] as const) {
    it(`${nome} sai começando no zero`, async () => {
      const original = join("tests/fixtures/audio", nome);
      expect(inicio(original)).toBeLessThan(0); // a amostra tem mesmo o defeito
      const r = await transcodificarNotaDeVoz({ buffer: readFileSync(original), mime });
      expect(r.convertido).toBe(true);
      expect(r.mime).toBe(VOICE_MIME);
      const saida = join(dir, `${nome}.saida.ogg`);
      writeFileSync(saida, r.buffer);
      expect(inicio(saida)).toBe(0);
    });
  }
});

/**
 * C01 (c01.31): as notas de 12/11 20h25 e 13/11 14h57 já recodificadas pela c01.30
 * não tocaram ("Não consegui baixar seu áudio"). A primeira página de som terminava
 * em 47976 com 48000 amostras: começo em -24 amostras, que o `start_time` do
 * ffprobe arredonda para -0,0005 s. A causa é 1 ms de tropeço no tempo de um
 * pedaço do webm do Chrome, que a recodificação repassava. A amostra abaixo é a
 * gravação do Chrome (microfone falso) com o pedaço 10 adiantado 1 ms.
 */
function inicioDaPrimeiraPagina(ogg: Buffer): number {
  const amostras = (p: Buffer): number => {
    const c = p[0]! >> 3;
    const n = c < 12 ? [480, 960, 1920, 2880][c % 4]! : c < 16 ? [480, 960][c % 2]! : [120, 240, 480, 960][c % 4]!;
    const codigo = p[0]! & 3;
    return n * (codigo === 0 ? 1 : codigo < 3 ? 2 : p[1]! & 0x3f);
  };
  let i = 0;
  for (let pagina = 0; i < ogg.length; pagina++) {
    const segs = ogg[i + 26]!;
    const lacos = [...ogg.subarray(i + 27, i + 27 + segs)];
    const corpo = i + 27 + segs;
    if (pagina === 2) {
      // páginas 0 e 1 são OpusHead e OpusTags; a 2 é a primeira de som
      let soma = 0;
      let ini = corpo;
      let tam = 0;
      for (const l of lacos) {
        tam += l;
        if (l < 255) {
          if (tam > 0) soma += amostras(ogg.subarray(ini, ini + tam));
          ini += tam;
          tam = 0;
        }
      }
      return Number(ogg.readBigInt64LE(i + 6)) - soma;
    }
    i = corpo + lacos.reduce((a, b) => a + b, 0);
  }
  throw new Error("ogg sem página de som");
}

describe.skipIf(!temFfmpegComOpus())("com o ffmpeg de verdade: tempo torto no meio da gravação", () => {
  it("a primeira página de som começa no zero, com pre-skip 312", async () => {
    const original = readFileSync("tests/fixtures/audio/nota-voz-chrome-tempo-torto.webm");
    const r = await transcodificarNotaDeVoz({ buffer: original, mime: "audio/webm;codecs=opus" });
    expect(r.convertido).toBe(true);
    expect(inicioDaPrimeiraPagina(r.buffer)).toBe(0);
    const cabecalho = r.buffer.indexOf("OpusHead");
    expect(r.buffer.readUInt16LE(cabecalho + 10)).toBe(312);
  });
});
