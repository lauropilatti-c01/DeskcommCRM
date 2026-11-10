/* eslint-disable @typescript-eslint/no-explicit-any -- dublê do banco e do transporte, sem rede */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CHANNEL_PROVIDER_META } from "@/lib/channels/capabilities";
const envio = vi.fn();
const pessoa = vi.fn();
const segurar = vi.fn();
vi.mock("@/app/api/v1/messages/_handler", () => ({
  sendMessageHandler: (...args: any[]) => envio(...args),
}));
vi.mock("@/lib/comercial-operacoes/consultas", () => ({
  pessoaDaChave: (...args: any[]) => pessoa(...args),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/messaging/ritmo-do-envio-por-token", () => ({
  depsDoRitmo: async () => ({}),
  segurarEnvioPorToken: (...args: any[]) => segurar(...args),
  registrarEnvioPorToken: async () => {},
}));
import * as modelos from "./enviar-modelo-meta";
import { codigoDaPrevia } from "./modelos-meta";
import type { McpContext } from "../types";
const ORG = "22222222-2222-4222-8222-222222222222",
  CONV = "33333333-3333-4333-8333-333333333333",
  TOKEN = "44444444-4444-4444-8444-444444444444",
  SESSION = "55555555-5555-4555-8555-555555555555";
function banco() {
  const tables: Record<string, any[]> = {
    conversations: [
      { id: CONV, organization_id: ORG, contact_id: "contato", channel_session_id: SESSION },
    ],
    contacts: [
      {
        id: "contato",
        organization_id: ORG,
        display_name: "Lead Teste",
        phone_number: "5511999990000",
        is_blocked: false,
        is_personal: false,
        is_anonymized: false,
      },
    ],
    channel_sessions: [
      {
        id: SESSION,
        organization_id: ORG,
        provider: CHANNEL_PROVIDER_META,
        status: "WORKING",
        meta_phone_number_id: "numero",
        phone_number: "5511888880000",
        display_name: "Canal de teste",
        meta_waba_id: "conta",
        archived_at: null,
      },
    ],
    meta_templates: [
      {
        organization_id: ORG,
        channel_session_id: SESSION,
        name: "teste",
        language: "pt_BR",
        status: "APPROVED",
        category: "UTILITY",
        contract_hash: "hash1",
        parameter_format: "POSITIONAL",
        components: [{ type: "BODY", text: "Olá {{1}}, seu material está disponível." }],
      },
    ],
    api_tokens: [
      {
        id: TOKEN,
        organization_id: ORG,
        name: "Atendente Teste",
        scopes: ["mcp:read", "messages:write", "meta_templates:send", "pessoa:teste"],
        revoked_at: null,
      },
    ],
    idempotency_keys: [],
  };
  let erroReserva = false,
    erroRecibo = false;
  const db = {
    from(table: string) {
      let op = "select",
        payload: any;
      const filtros: Array<(r: any) => boolean> = [];
      const run = () => {
        const rows = tables[table] ?? [];
        if (op === "insert") {
          if (erroReserva)
            return { data: null, error: { code: "08006", message: "banco indisponível" } };
          if (
            rows.some(
              (r) =>
                r.organization_id === payload.organization_id &&
                r.key === payload.key &&
                r.endpoint === payload.endpoint,
            )
          )
            return { data: null, error: { code: "23505" } };
          rows.push({ id: "recibo" + rows.length, ...payload });
          return { data: null, error: null };
        }
        const matches = rows.filter((r) => filtros.every((f) => f(r)));
        if (op === "update" && erroRecibo) return { data: null, error: { code: "08006" } };
        if (op === "update") matches.forEach((r) => Object.assign(r, payload));
        return { data: matches, error: null };
      };
      const q: any = {
        select: () => q,
        eq: (k: string, v: any) => (filtros.push((r) => r[k] === v), q),
        is: (k: string, v: any) => (filtros.push((r) => r[k] === v), q),
        gt: (k: string, v: any) => (filtros.push((r) => r[k] > v), q),
        insert: (x: any) => ((op = "insert"), (payload = x), q),
        update: (x: any) => ((op = "update"), (payload = x), q),
        maybeSingle: async () => {
          const r = run();
          return { ...r, data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data };
        },
        then: (ok: any, bad: any) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
  };
  return {
    tables,
    db,
    erroReserva: () => {
      erroReserva = true;
    },
    erroRecibo: () => {
      erroRecibo = true;
    },
  };
}
const input = {
  conversation_id: CONV,
  nome: "teste",
  idioma: "pt_BR",
  valores: { "1": "Ana" },
  chave_de_envio: "operacao-teste-1",
  confirmar: false,
};
let b: ReturnType<typeof banco>, ctx: McpContext;
function tool() {
  const t = (modelos as any).crmEnviarModeloMeta;
  expect(t, "ferramenta de envio individual deve existir").toBeDefined();
  return t;
}
const chamar = (args: any = input, c = ctx) =>
  tool().handler(z.object(tool().inputSchema).parse(args), c);
const confirmar = async () => {
  const p = await chamar();
  return { ...input, confirmar: true, codigo_de_confirmacao: p.codigo_de_confirmacao };
};
beforeEach(() => {
  vi.useRealTimers();
  b = banco();
  ctx = {
    organizationId: ORG,
    apiTokenId: TOKEN,
    role: "agent",
    actor: { type: "api_token", id: TOKEN },
    requestId: "req",
    supabase: b.db,
  } as any;
  pessoa.mockReset().mockResolvedValue({ nome: "Atendente Teste", user_id: "pessoa" });
  segurar.mockReset().mockResolvedValue({});
  envio.mockReset().mockImplementation(async (_db, context) => {
    await context.beforeExternalSend?.();
    return { id: "msg1", status: "sent", external_id: "wamid1", sent_at: "2026-11-10T10:00:00Z" };
  });
});
describe("envio humano de modelo pelo MCP", () => {
  it("prévia exata e categoria sem envio nem reserva", async () => {
    const r = await chamar();
    expect(r).toMatchObject({
      etapa: "previa",
      nenhum_envio_realizado: true,
      categoria: "UTILITY",
      mensagem: { corpo: "Olá Ana, seu material está disponível." },
    });
    expect(r.codigo_de_confirmacao).toBeTruthy();
    expect(envio).not.toHaveBeenCalled();
    expect(b.tables.idempotency_keys).toHaveLength(0);
  });
  it("envia pelo handler e retorna recibo persistido; repetir não envia de novo", async () => {
    const args = await confirmar();
    expect(await chamar(args)).toMatchObject({
      etapa: "recibo",
      message_id: "msg1",
      status: "sent",
    });
    expect(await chamar(args)).toMatchObject({ message_id: "msg1", deduplicado: true });
    expect(envio).toHaveBeenCalledTimes(1);
    expect(envio.mock.calls[0]![2]).toMatchObject({
      type: "template",
      template_name: "teste",
      template_language: "pt_BR",
      template_values: { "1": "Ana" },
      body: "Olá Ana, seu material está disponível.",
    });
  });
  it.each(["MARKETING", "UTILITY"])("aceita categoria aprovada %s", async (category) => {
    b.tables.meta_templates![0].category = category;
    expect(await chamar(await confirmar())).toMatchObject({ message_id: "msg1" });
  });
  it("recusa confirmação sem prévia e conteúdo mudado", async () => {
    expect(
      await chamar({ ...input, confirmar: true, codigo_de_confirmacao: "0000000000000000" }),
    ).toMatchObject({ recusa: "previa_invalida" });
    const args = await confirmar();
    expect(await chamar({ ...args, valores: { "1": "Outra" } })).toMatchObject({
      recusa: "previa_invalida",
    });
    expect(envio).not.toHaveBeenCalled();
  });
  it("recusa outra chave e outra organização", async () => {
    const args = await confirmar();
    expect(await chamar(args, { ...ctx, apiTokenId: "outro" })).toHaveProperty("recusa");
    expect(await chamar(args, { ...ctx, organizationId: "outra" })).toHaveProperty("recusa");
    expect(envio).not.toHaveBeenCalled();
  });
  it("recusa IA e chave sem pessoa/permissão de envio", async () => {
    expect(
      await chamar(input, {
        ...ctx,
        actor: { type: "ai_agent", id: "ai", role: "ai_operator" },
        role: "ai_operator",
      }),
    ).toMatchObject({ recusa: "so_pessoa" });
    b.tables.api_tokens![0].scopes = ["meta_templates:write"];
    expect(await chamar()).toMatchObject({ recusa: "sem_permissao_envio" });
    expect(envio).not.toHaveBeenCalled();
  });
  it.each(["is_blocked", "is_personal", "is_anonymized"])("recusa contato %s", async (field) => {
    b.tables.contacts![0][field] = true;
    expect(await chamar()).toHaveProperty("recusa");
    expect(envio).not.toHaveBeenCalled();
  });
  it.each(["PENDING", "PAUSED", "REJECTED"])("recusa modelo %s", async (status) => {
    b.tables.meta_templates![0].status = status;
    expect(await chamar()).toMatchObject({ recusa: "modelo_nao_aprovado" });
    expect(envio).not.toHaveBeenCalled();
  });
  it("recusa parâmetros faltando e mídia na primeira fatia", async () => {
    expect(await chamar({ ...input, valores: {} })).toMatchObject({ recusa: "valores_invalidos" });
    b.tables.meta_templates![0].components.unshift({ type: "HEADER", format: "IMAGE" });
    expect(await chamar()).toMatchObject({ recusa: "somente_texto" });
    expect(envio).not.toHaveBeenCalled();
  });
  it("mudança do contrato ou destinatário invalida prévia", async () => {
    const args = await confirmar();
    b.tables.meta_templates![0].components[0].text = "Texto alterado {{1}}";
    expect(await chamar(args)).toMatchObject({ recusa: "previa_invalida" });
    expect(envio).not.toHaveBeenCalled();
  });
  it("revalida imediatamente antes do efeito externo", async () => {
    const args = await confirmar();
    envio.mockImplementationOnce(async (_db, c) => {
      b.tables.contacts![0].is_blocked = true;
      await c.beforeExternalSend();
      throw Error("não deveria alcançar");
    });
    const r = await chamar(args);
    expect(r).toMatchObject({ etapa: "recibo", status: "recusado", nenhum_envio_realizado: true });
    expect(r.orientacao).toMatch(/nenhuma mensagem/i);
  });
  it("duas confirmações simultâneas reservam antes do envio", async () => {
    const args = await confirmar();
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    envio.mockImplementationOnce(async () => {
      await barrier;
      return { id: "msg1", status: "sent" };
    });
    const a = chamar(args);
    await vi.waitFor(() => expect(envio).toHaveBeenCalledTimes(1));
    expect(await chamar(args)).toMatchObject({ recusa: "envio_em_curso" });
    release();
    await a;
    expect(envio).toHaveBeenCalledTimes(1);
  });
  it("falha de reserva não chega ao handler", async () => {
    const args = await confirmar();
    b.erroReserva();
    await expect(chamar(args)).rejects.toThrow();
    expect(envio).not.toHaveBeenCalled();
  });
  it("resultado incerto fica reservado, sem repetir automaticamente", async () => {
    const args = await confirmar();
    envio.mockRejectedValueOnce(new Error("resposta perdida"));
    expect(await chamar(args)).toMatchObject({ status: "incerto" });
    expect(await chamar(args)).toMatchObject({ status: "incerto", deduplicado: true });
    expect(envio).toHaveBeenCalledTimes(1);
  });
  it("falha em salvar recibo mantém reserva e não oferece sucesso confirmado", async () => {
    const args = await confirmar();
    b.erroRecibo();
    await expect(chamar(args)).rejects.toThrow(/recibo/i);
    expect(await chamar(args)).toMatchObject({ recusa: "envio_em_curso" });
    expect(envio).toHaveBeenCalledTimes(1);
  });
  it("chave reutilizada com outro conteúdo é conflito, mesmo após nova prévia", async () => {
    await chamar(await confirmar());
    const outro = { ...input, valores: { "1": "Beatriz" } };
    const p = await chamar(outro);
    expect(
      await chamar({ ...outro, confirmar: true, codigo_de_confirmacao: p.codigo_de_confirmacao }),
    ).toMatchObject({ recusa: "chave_reutilizada" });
    expect(envio).toHaveBeenCalledTimes(1);
  });
  it("prévia vencida recusa antes da reserva", async () => {
    vi.useFakeTimers();
    const args = await confirmar();
    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    expect(await chamar(args)).toMatchObject({ recusa: "previa_invalida" });
    expect(envio).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
  it("contato ou canal trocado exige nova prévia", async () => {
    const args = await confirmar();
    b.tables.contacts![0].phone_number = "5511999991111";
    expect(await chamar(args)).toMatchObject({ recusa: "previa_invalida" });
    expect(envio).not.toHaveBeenCalled();
  });
  it("modelo NAMED usa as mesmas variáveis do Inbox", async () => {
    const m = b.tables.meta_templates![0];
    m.parameter_format = "NAMED";
    m.components = [{ type: "BODY", text: "Olá {{nome}}" }];
    const dados = { ...input, valores: { nome: "Ana" } };
    const p = await chamar(dados);
    expect(p.mensagem.corpo).toBe("Olá Ana");
    expect(
      await chamar({ ...dados, confirmar: true, codigo_de_confirmacao: p.codigo_de_confirmacao }),
    ).toMatchObject({ message_id: "msg1" });
  });
  it("reserva em curso continua bloqueando após 61 segundos", async () => {
    const args = await confirmar();
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    envio.mockImplementationOnce(async () => {
      await barrier;
      return { id: "msg1", status: "sent" };
    });
    const a = chamar(args);
    await vi.waitFor(() => expect(envio).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61000);
    expect(await chamar(args)).toMatchObject({ recusa: "envio_em_curso" });
    release();
    await a;
    vi.useRealTimers();
    expect(envio).toHaveBeenCalledTimes(1);
  });
  it("recusa grupo e texto preenchido acima do limite", async () => {
    b.tables.conversations![0].is_group = true;
    expect(await chamar()).toHaveProperty("recusa");
    b.tables.conversations![0].is_group = false;
    expect(await chamar({ ...input, valores: { "1": "x".repeat(4096) } })).toMatchObject({
      recusa: "valores_invalidos",
    });
    expect(envio).not.toHaveBeenCalled();
  });
  it("envio exige messages:write; mcp:write genérico não substitui", async () => {
    expect(tool().requiresScope).toBe("meta_templates:send");
    b.tables.api_tokens![0].scopes = ["mcp:read", "mcp:write", "meta_templates:write"];
    expect(await chamar()).toMatchObject({ recusa: "sem_permissao_envio" });
    expect(envio).not.toHaveBeenCalled();
  });
  it("chave revogada depois da prévia não envia", async () => {
    const args = await confirmar();
    b.tables.api_tokens![0].revoked_at = new Date().toISOString();
    expect(await chamar(args)).toMatchObject({ recusa: "sem_permissao_envio" });
    expect(envio).not.toHaveBeenCalled();
  });
  it("messages:write sem identidade pessoal não envia", async () => {
    pessoa.mockResolvedValue(null);
    b.tables.api_tokens![0].scopes = ["mcp:read", "messages:write"];
    expect(await chamar()).toMatchObject({ recusa: "sem_permissao_envio" });
    expect(envio).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "criar + messages:write não concede envio, vínculo=%s",
    async (vinculada) => {
      b.tables.api_tokens![0].scopes = [
        "messages:write",
        "meta_templates:write",
        ...(vinculada ? ["pessoa:teste"] : []),
      ];
      if (!vinculada) pessoa.mockResolvedValue(null);
      expect(await chamar()).toMatchObject({ recusa: "sem_permissao_envio" });
      expect(envio).not.toHaveBeenCalled();
    },
  );
  it("concessão específica sem vínculo pessoal usa envio, não criação", async () => {
    pessoa.mockResolvedValue(null);
    b.tables.api_tokens![0].scopes = ["messages:write", "meta_templates:send"];
    expect(await chamar()).toMatchObject({ etapa: "previa", pessoa: "Atendente Teste" });
  });
  it("o handler recebe a proibição de fila", async () => {
    await chamar(await confirmar());
    expect(envio.mock.calls[0]![1].immediateOnly).toBe(true);
  });

  it("erro do ritmo antes do handler é recusa conhecida, não envio incerto", async () => {
    const args = await confirmar();
    segurar.mockRejectedValueOnce(new Error("ritmo indisponível"));
    expect(await chamar(args)).toMatchObject({ status: "recusado", nenhum_envio_realizado: true });
    expect(envio).not.toHaveBeenCalled();
  });
  it("assinatura da criação não equivale à assinatura de envio", () => {
    const base = { organizationId: ORG, apiTokenId: TOKEN, wabaId: "conta" };
    const r = { nome: "teste", idioma: "pt_BR", categoria: "UTILITY" as const };
    expect(codigoDaPrevia(base, r, [], 123)).not.toBe(
      codigoDaPrevia(base, r, [], 123, "c01:modelo-meta:envio:v1"),
    );
  });
});
