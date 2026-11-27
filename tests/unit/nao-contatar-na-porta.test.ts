/**
 * (C01, -c01.39) A PORTA DE SAÍDA RECUSA O ENVIO AUTOMÁTICO PARA QUEM TEM A ETIQUETA "NÃO CHAMAR".
 *
 * Automático = `ctx.proactiveContext` (acompanhamento, campanha, automação, prospecção) ou a
 * marca `metadata.c01_retomada` (a retomada das 10h/16h). A resposta da Marina a quem escreveu,
 * a pessoa da equipe e o Claude da equipe pelo MCP chegam sem nenhum dos dois e passam.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import type { HandlerCtx } from "@/lib/api/handlers/types";
import { ApiError } from "@/lib/api/types";
import type { SendMessageInput } from "@/lib/schemas";
import { contatoNaoContatar, sqlNaoContatar, temEtiquetaNaoContatar } from "@/lib/contacts/nao-contatar";
import { criarDubleDoHandler } from "@/tests/helpers/duble-do-handler";

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: null }) }) },
  }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));

const ORG = "11111111-1111-4111-8111-111111111111";
const CONV = "22222222-2222-4222-8222-222222222222";
const CONTATO = "33333333-3333-4333-8333-333333333333";
const USER = "55555555-5555-4555-8555-555555555555";

function conversa(tags: string[] = []) {
  return {
    id: CONV,
    organization_id: ORG,
    contact_id: CONTATO,
    channel_session_id: "44444444-4444-4444-8444-444444444444",
    is_group: false,
    group_chat_id: null,
    // Cliente escreveu agora: a janela de 24 h não interfere nos casos por token.
    last_inbound_at: new Date().toISOString(),
    contacts: { phone_number: "+5531999998888", wa_identity: null, is_blocked: false, is_personal: false, tags },
    channel_sessions: { provider: "waha", waha_session_name: "default", status: "WORKING", archived_at: null },
  };
}
const texto = { conversation_id: CONV, type: "text", body: "oi" } as SendMessageInput;
const automatico: HandlerCtx = {
  organization_id: ORG,
  actor: { type: "webhook_source", id: "enr-1" },
  requestId: "req-1",
  proactiveContext: { organizationId: ORG, contactId: CONTATO },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function semCanal() {
  vi.stubEnv("WAHA_API_BASE_URL", "");
  vi.stubEnv("WAHA_API_KEY", "");
}

describe("sendMessageHandler × etiqueta não chamar", () => {
  it("envio automático para contato com a etiqueta → 403 nao_contatar, nenhuma linha nasce", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { supabase, mensagens } = criarDubleDoHandler({ conversation: conversa(["aluno", "nao-contatar"]) });
    const erro = await sendMessageHandler(supabase, automatico, texto).catch((e: unknown) => e);
    expect(erro).toBeInstanceOf(ApiError);
    expect(erro).toMatchObject({ status: 403, details: { motivo: "nao_contatar" } });
    expect(mensagens).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("etiqueta só num negócio do contato também bloqueia (a retomada, pela marca)", async () => {
    const { supabase, mensagens } = criarDubleDoHandler({
      conversation: conversa(),
      negocios: [
        { organization_id: ORG, contact_id: "outro", tags: ["nao-contatar"] },
        { organization_id: ORG, contact_id: CONTATO, tags: ["formulario-respondido", "nao-contatar"] },
      ],
    });
    const retomada: HandlerCtx = { organization_id: ORG, actor: { type: "api_token", id: "tok" }, requestId: "r" };
    const erro = await sendMessageHandler(supabase, retomada, { ...texto, metadata: { c01_retomada: "10h" } }).catch((e: unknown) => e);
    expect(erro).toMatchObject({ status: 403, details: { motivo: "nao_contatar" } });
    expect(mensagens).toHaveLength(0);
  });

  it("negócio de outro contato com a etiqueta não bloqueia este", async () => {
    semCanal();
    const { supabase } = criarDubleDoHandler({
      conversation: conversa(),
      negocios: [{ organization_id: ORG, contact_id: "outro", tags: ["nao-contatar"] }],
    });
    expect((await sendMessageHandler(supabase, automatico, texto)).status).toBe("queued");
  });

  it.each([
    ["pessoa da equipe", { type: "user", id: USER }],
    ["resposta da Marina a quem escreveu", { type: "ai_agent", id: "agente" }],
    ["Claude da equipe pelo MCP", { type: "api_token", id: "tok" }],
    ["aviso fora do horário", { type: "webhook_source", id: "agent-engine" }],
  ] as const)("%s, sem proactiveContext nem marca da retomada → passa", async (_nome, actor) => {
    semCanal();
    const { supabase, mensagens } = criarDubleDoHandler({
      conversation: conversa(["nao-contatar"]),
      negocios: [{ organization_id: ORG, contact_id: CONTATO, tags: ["nao-contatar"] }],
    });
    const msg = await sendMessageHandler(supabase, { organization_id: ORG, actor, requestId: "r" } as HandlerCtx, texto);
    expect(msg.status).toBe("queued");
    expect(mensagens).toHaveLength(1);
  });

  it("controle: envio automático sem a etiqueta segue", async () => {
    semCanal();
    const { supabase } = criarDubleDoHandler({ conversation: conversa(["aluno"]) });
    expect((await sendMessageHandler(supabase, automatico, texto)).status).toBe("queued");
  });
});

describe("(c01.39) etiqueta que entra depois da entrada da porta (gravação, ritmo, espera)", () => {
  function comCanal() {
    vi.stubEnv("WAHA_API_BASE_URL", "http://127.0.0.1:1");
    vi.stubEnv("WAHA_API_KEY", "ficticio");
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ id: "recibo" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it.each([
    ["no contato", "contato"],
    ["num negócio", "negocio"],
  ] as const)("etiqueta %s durante a espera: o provedor não é chamado, a linha fica failed nao_contatar e o 403 sobe", async (_n, onde) => {
    const fetchMock = comCanal();
    let tagsAgora: string[] = [];
    const negocios: Array<Record<string, unknown>> = [];
    const { supabase, mensagens } = criarDubleDoHandler({
      conversation: conversa(),
      negocios,
      tagsDoContatoNaHora: () => tagsAgora,
    });
    const ctx: HandlerCtx = {
      ...automatico,
      beforeExternalSend: async () => {
        if (onde === "contato") tagsAgora = ["nao-contatar"];
        else negocios.push({ organization_id: ORG, contact_id: CONTATO, tags: ["nao-contatar"] });
      },
    };
    const erro = await sendMessageHandler(supabase, ctx, texto).catch((e: unknown) => e);
    expect(erro).toMatchObject({ status: 403, details: { motivo: "nao_contatar" } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mensagens).toHaveLength(1);
    expect(mensagens[0]).toMatchObject({ status: "failed", error_code: "nao_contatar" });
  });

  it("o lembrete de compromisso (c01EnvioAutomatico, sem proactiveContext) também é relido no último corte", async () => {
    const fetchMock = comCanal();
    let tagsAgora: string[] = [];
    const { supabase } = criarDubleDoHandler({ conversation: conversa(), tagsDoContatoNaHora: () => tagsAgora });
    const lembrete: HandlerCtx = {
      organization_id: ORG,
      actor: { type: "webhook_source", id: "compromisso-1" },
      requestId: "agenda-reminder:compromisso-1",
      c01EnvioAutomatico: true,
      beforeExternalSend: async () => {
        tagsAgora = ["nao-contatar"];
      },
    };
    const erro = await sendMessageHandler(supabase, lembrete, texto).catch((e: unknown) => e);
    expect(erro).toMatchObject({ status: 403, details: { motivo: "nao_contatar" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("controle: sem a etiqueta, o envio automático chega ao provedor", async () => {
    const fetchMock = comCanal();
    const { supabase } = criarDubleDoHandler({ conversation: conversa() });
    const msg = await sendMessageHandler(supabase, { ...automatico, beforeExternalSend: async () => {} }, texto);
    expect(fetchMock).toHaveBeenCalled();
    expect(msg.status).not.toBe("failed");
  });
});

describe("ajudante da etiqueta", () => {
  it("compara normalizado e só aceita texto", () => {
    expect(temEtiquetaNaoContatar([" Nao-Contatar "])).toBe(true);
    expect(temEtiquetaNaoContatar(["nao-contatar-depois", 1, null])).toBe(false);
    expect(temEtiquetaNaoContatar(null)).toBe(false);
  });

  it("falha na leitura do negócio sobe (o envio automático não sai às cegas)", async () => {
    const sb = {
      from: () => {
        const q = {
          select: () => q, eq: () => q, contains: () => q, limit: () => q,
          then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: "caiu" } }).then(ok),
        };
        return q;
      },
    } as never;
    await expect(contatoNaoContatar(sb, ORG, CONTATO, [])).rejects.toThrow(/nao_contatar_leitura/);
  });

  it("o SQL cobre o contato e qualquer negócio dele", () => {
    const sql = sqlNaoContatar("c");
    expect(sql).toContain("'nao-contatar' = any(c.tags)");
    expect(sql).toMatch(/from crm_leads nc_l\s+where nc_l.organization_id = c.organization_id and nc_l.contact_id = c.id/);
  });
});
