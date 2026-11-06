import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * (C01, CRM-inbound-recusa) Tipo de mensagem DESCONHECIDO não morre no CHECK.
 *
 * Parser e ingestão reais; o banco falso aplica o vocabulário fechado do CHECK
 * `messages_type_check` e a unicidade (organization_id, external_id). Nenhum
 * envio real nem IA: os efeitos pós-entrada são dublês.
 */

const TIPOS_DO_CHECK = [
  "text", "image", "video", "audio", "document", "sticker",
  "location", "contact", "reaction", "system", "template",
];
const TELEFONE = "5511999990000";
const SEGREDO = "SEGREDO-DO-PEDIDO";

const estado = vi.hoisted(() => ({
  linhas: [] as Array<Record<string, unknown>>,
  eventos: [] as string[],
  textosPosEntrada: [] as Array<string | null>,
  falhaForcada: null as null | { code: string; message: string },
  logger: { warn: [] as unknown[], error: [] as unknown[], info: [] as unknown[], debug: [] as unknown[] },
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    warn: (...a: unknown[]) => estado.logger.warn.push(a),
    error: (...a: unknown[]) => estado.logger.error.push(a),
    info: (...a: unknown[]) => estado.logger.info.push(a),
    debug: (...a: unknown[]) => estado.logger.debug.push(a),
  },
}));
vi.mock("@/lib/audit", () => ({ audit: async () => undefined }));
vi.mock("@/lib/escalacao/atendimento-manual", () => ({ pausarIaPorAtendimentoManual: async () => undefined }));
vi.mock("@/lib/escalacao/numero-interno-de-aviso", () => ({
  ehNumeroInternoDeAviso: async () => false,
  registrarMensagemIgnorada: async () => undefined,
}));
vi.mock("@/lib/escalacao/resposta-whatsapp-ao-caso", () => ({
  consumirRespostaDoSuporteNoWhatsApp: async () => false,
}));
vi.mock("@/lib/channels/contato-por-telefone", () => ({ encontrarContatoPorTelefone: async () => null }));
vi.mock("@/lib/channels/marcar-conversa", () => ({ marcarConversaComMensagem: async () => undefined }));
vi.mock("@/lib/channels/reacao", () => ({ gravarReacaoDeMensagem: async () => ({ status: "falha", motivo: "nao_usado" }) }));
vi.mock("@/lib/channels/pos-entrada", () => ({
  aplicarEfeitosPosEntrada: async (_a: unknown, p: { texto: string | null }) => {
    estado.textosPosEntrada.push(p.texto);
  },
}));

import { ingestMetaInbound } from "@/lib/channels/meta/ingest";
import { parseMetaWebhook, type InboundMessageEvent } from "@/lib/channels/meta/webhook";

function criarAdmin() {
  return {
    from(tabela: string) {
      if (tabela === "channel_sessions") {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          is: () => chain,
          maybeSingle: async () => ({ data: { id: "sess-1", organization_id: "org-1" }, error: null }),
        };
        return chain;
      }
      if (tabela === "messages") {
        return {
          insert: (p: Record<string, unknown>) => ({
            select: () => ({
              maybeSingle: async () => {
                if (estado.falhaForcada) return { data: null, error: estado.falhaForcada };
                if (!TIPOS_DO_CHECK.includes(String(p.type))) {
                  return {
                    data: null,
                    error: { code: "23514", message: 'new row for relation "messages" violates check constraint "messages_type_check"' },
                  };
                }
                if (estado.linhas.some((l) => l.organization_id === p.organization_id && l.external_id === p.external_id)) {
                  return { data: null, error: { code: "23505", message: "duplicate key value" } };
                }
                const linha = { ...p, id: `msg-${estado.linhas.length + 1}` };
                estado.linhas.push(linha);
                return { data: { id: linha.id }, error: null };
              },
            }),
          }),
          select: () => {
            const filtros: Record<string, unknown> = {};
            const chain: Record<string, unknown> = {
              eq: (c: string, v: unknown) => {
                filtros[c] = v;
                return chain;
              },
              maybeSingle: async () => {
                const l = estado.linhas.find((x) => Object.entries(filtros).every(([c, v]) => x[c] === v));
                return { data: l ? { id: l.id } : null, error: null };
              },
            };
            return chain;
          },
        };
      }
      throw new Error(`tabela inesperada: ${tabela}`);
    },
    rpc: async (nome: string, args: Record<string, unknown>) => {
      if (nome === "fn_upsert_wa_contact") return { data: "contact-1", error: null };
      if (nome === "fn_upsert_wa_conversation") return { data: "conv-1", error: null };
      if (nome === "emit_event") estado.eventos.push(String(args?.p_event_type));
      return { data: null, error: null };
    },
  };
}

function envelope(mensagem: Record<string, unknown>) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550000000", phone_number_id: "phone-1" },
              contacts: [{ profile: { name: "Contato" }, wa_id: TELEFONE }],
              messages: [{ from: TELEFONE, timestamp: "1790000000", ...mensagem }],
            },
          },
        ],
      },
    ],
  };
}

async function receber(mensagem: Record<string, unknown>) {
  const eventos = parseMetaWebhook(envelope(mensagem) as never);
  const e = eventos.find((ev) => ev.kind === "inbound_message") as InboundMessageEvent | undefined;
  expect(e).toBeDefined();
  return ingestMetaInbound(criarAdmin() as never, e!, { organizationId: "org-1" } as never);
}

const espioes: Array<ReturnType<typeof vi.spyOn>> = [];

function tudoQueFoiLogado(): string {
  const chamadas = [...espioes.flatMap((s) => s.mock.calls), ...Object.values(estado.logger).flat()];
  return JSON.stringify(chamadas);
}

beforeEach(() => {
  estado.linhas.length = 0;
  estado.eventos.length = 0;
  estado.textosPosEntrada.length = 0;
  estado.falhaForcada = null;
  for (const k of Object.keys(estado.logger) as Array<keyof typeof estado.logger>) estado.logger[k].length = 0;
  for (const m of ["error", "warn", "log", "info"] as const) {
    espioes.push(vi.spyOn(console, m).mockImplementation(() => undefined));
  }
});

afterEach(() => {
  while (espioes.length) espioes.pop()!.mockRestore();
});

describe("tipos conhecidos mantêm o comportamento", () => {
  it("texto", async () => {
    const r = await receber({ id: "wamid.TXT", type: "text", text: { body: "oi" } });
    expect(r.status).toBe("ingested");
    expect(estado.linhas[0]).toMatchObject({ type: "text", body: "oi", media_url: null, metadata: {} });
  });

  it("imagem: ponteiro de mídia e pedido de persistência", async () => {
    const r = await receber({ id: "wamid.IMG", type: "image", image: { id: "MEDIA1", mime_type: "image/jpeg" } });
    expect(r.status).toBe("ingested");
    expect(estado.linhas[0]).toMatchObject({ type: "image", media_url: "meta-media:MEDIA1", media_mime: "image/jpeg" });
    expect(estado.eventos).toEqual(["media.persist_requested"]);
  });

  it("formulário (nfm_reply) mantém metadata.interactive e context_id", async () => {
    const r = await receber({
      id: "wamid.FLOW",
      type: "interactive",
      context: { from: "15550000000", id: "wamid.ORIGEM" },
      interactive: { type: "nfm_reply", nfm_reply: { name: "flow", body: "Sent", response_json: '{"flow_token":"t1"}' } },
    });
    expect(r.status).toBe("ingested");
    const linha = estado.linhas[0]!;
    expect(linha.type).toBe("text");
    expect(linha.metadata).toMatchObject({
      interactive: { type: "nfm_reply", flow_token: "t1" },
      raw_type: "interactive",
      context_id: "wamid.ORIGEM",
    });
  });
});

describe("tipo desconhecido e ausente", () => {
  it("desconhecido entra como text sem fala, sem mídia, com o original no metadata", async () => {
    const corpo = { id: "MEDIA-FALSO", url: "https://exemplo.invalid/x", catalog_id: "cat", text: SEGREDO };
    const r = await receber({ id: "wamid.ORD", type: "order", order: corpo });
    expect(r.status).toBe("ingested");
    expect(estado.linhas).toHaveLength(1);
    expect(estado.linhas[0]).toMatchObject({ type: "text", body: null, media_url: null, media_mime: null });
    expect(estado.linhas[0]!.metadata).toEqual({ raw_type: "order", raw_body: corpo, unsupported_type: "desconhecido" });
    expect(estado.eventos).toEqual([]);
    expect(estado.textosPosEntrada).toEqual([null]);
    const logado = tudoQueFoiLogado();
    expect(logado).not.toContain(SEGREDO);
    expect(logado).not.toContain(TELEFONE);
  });

  it("ausente tem representação diagnóstica própria", async () => {
    const r = await receber({ id: "wamid.SEMTIPO" });
    expect(r.status).toBe("ingested");
    expect(estado.linhas[0]).toMatchObject({ type: "text", body: null, media_url: null });
    expect(estado.linhas[0]!.metadata).toEqual({ raw_type: null, raw_body: null, unsupported_type: "ausente" });
  });
});

describe("reentrega e isolamento", () => {
  it("mesma mensagem duas vezes: uma linha e `duplicate` confirmado", async () => {
    const msg = { id: "wamid.DUP", type: "order", order: { catalog_id: "cat" } };
    expect((await receber(msg)).status).toBe("ingested");
    expect(await receber(msg)).toEqual({ status: "duplicate" });
    expect(estado.linhas).toHaveLength(1);
  });

  it("23505 de linha de outro canal não vira duplicata", async () => {
    estado.linhas.push({
      id: "msg-x", organization_id: "org-1", external_id: "wamid.X", channel_session_id: "outra-sessao", direction: "inbound",
    });
    expect(await receber({ id: "wamid.X", type: "text", text: { body: "oi" } })).toEqual({
      status: "failed",
      reason: "duplicata_nao_confirmada",
    });
  });
});

describe("falha de insert", () => {
  it("motivo traz o tipo original escapado, sem conteúdo nem quebra de linha", async () => {
    estado.falhaForcada = { code: "XX000", message: `falha ${SEGREDO} ${TELEFONE}\nconteúdo de linha` };
    const tipo = "pedido\nINJ\u2028x";
    const r = await receber({ id: "wamid.FAIL", type: tipo, [tipo]: { text: SEGREDO } });
    expect(r.status).toBe("failed");
    const reason = (r as { reason: string }).reason;
    expect(reason).toContain("tipo_original=pedido\\u000aINJ\\u2028x");
    expect(reason).not.toMatch(/[\n\r\u2028\u2029]/);
    expect(reason).not.toContain(SEGREDO);
    expect(reason).not.toContain(TELEFONE);
    expect(estado.linhas).toHaveLength(0);
  });
});
