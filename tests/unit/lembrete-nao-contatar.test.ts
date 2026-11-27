/**
 * (C01, -c01.39) O LEMBRETE DE COMPROMISSO RESPEITA A ETIQUETA "NÃO CHAMAR".
 *
 * O lembrete é envio automático e sai pelo `sendMessageHandler` sem `proactiveContext`,
 * então a porta do handler não o pega: a conferência mora na rota, antes do carimbo.
 * Arnês: o mesmo PostgREST falso de `lembrete-carimbo-antes-do-envio.test.ts`, com
 * `crm_leads` (o negócio) e `contacts.tags` controláveis.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enviar: vi.fn(),
  carimbos: 0,
  tagsDoContato: [] as string[],
  negocios: [] as Array<{ id: string }>,
  erroNoNegocio: null as { message: string } | null,
  filtroDoNegocio: null as unknown,
}));

vi.mock("@/lib/auth/cron-auth", () => ({ autorizaCron: () => true }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/app/api/v1/messages/_handler", () => ({ sendMessageHandler: mocks.enviar }));
vi.mock("@/lib/automation/start-conversation", () => ({ ensureConversation: async () => "conversa-1" }));
vi.mock("@/lib/automation/janela-do-canal", () => ({ adiarAteAJanelaAbrir: async () => null }));
vi.mock("@/lib/automation/throttle", () => ({ espacarEnvio: async () => {} }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: async () => ({ data: 0, error: null }),
    from: (tabela: string) => {
      const unico: Record<string, unknown> = {
        contacts: {
          id: "contato-1", name: "Ana", display_name: null, phone_number: "+5531999998888",
          is_blocked: false, tags: mocks.tagsDoContato,
        },
        channel_sessions: { id: "canal-1", provider: "waha", status: "WORKING", archived_at: null },
        organizations: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
      };
      let ehCarimbo = false;
      const c: Record<string, unknown> = {};
      for (const m of ["select", "eq", "not", "gt", "lte", "order", "limit", "is", "or"]) c[m] = () => c;
      c.contains = (_col: string, valor: unknown) => {
        mocks.filtroDoNegocio = valor;
        return c;
      };
      c.update = () => {
        if (tabela === "calendar_appointments") {
          ehCarimbo = true;
          mocks.carimbos += 1;
        }
        return c;
      };
      c.maybeSingle = async () => ({ data: unico[tabela] ?? null, error: null });
      c.then = (r: (v: unknown) => unknown) =>
        Promise.resolve(
          ehCarimbo
            ? { data: null, error: null }
            : tabela === "crm_leads"
              ? { data: mocks.erroNoNegocio ? null : mocks.negocios, error: mocks.erroNoNegocio }
              : {
                  data:
                    tabela === "calendar_appointments"
                      ? [compromisso]
                      : tabela === "channel_sessions"
                        ? [unico.channel_sessions]
                        : null,
                  error: null,
                },
        ).then(r);
      return c;
    },
  }),
}));

import { GET } from "@/app/api/v1/cron/agenda-reminder/route";
import { ApiError } from "@/lib/api/types";

const pedido = () => new Request("http://localhost/api/v1/cron/agenda-reminder") as never;
const compromisso = {
  id: "c-1", organization_id: "org-1", contact_id: "contato-1", title: "Retorno",
  starts_at: new Date(Date.now() + 30 * 60_000).toISOString(), created_at: null, location_details: null,
  reminder_sent_offsets_minutes: null, organizations: { status: "active" },
  calendar_event_types: {
    name: "Consulta", reminder_enabled: true, reminder_minutes_before: 60, reminder_extra_offsets_minutes: null,
    reminder_template_name: null, reminder_body: null, reminder_bodies: null, location_details: null,
  },
};

beforeEach(() => {
  mocks.carimbos = 0;
  mocks.tagsDoContato = [];
  mocks.negocios = [];
  mocks.erroNoNegocio = null;
  mocks.filtroDoNegocio = null;
  mocks.enviar.mockReset();
  mocks.enviar.mockImplementation(async () => ({ id: "msg-1", status: "queued" }));
});

describe("agenda-reminder × etiqueta não chamar (c01.39)", () => {
  it("sem a etiqueta: o lembrete sai, como antes", async () => {
    const { data } = await (await GET(pedido())).json();
    expect(mocks.enviar).toHaveBeenCalledTimes(1);
    expect(data.enviados).toBe(1);
    expect(mocks.filtroDoNegocio).toEqual(["nao-contatar"]);
  });

  it("etiqueta no contato: não envia, não carimba e diz por quê", async () => {
    mocks.tagsDoContato = ["nao-contatar"];
    const { data } = await (await GET(pedido())).json();
    expect(mocks.enviar).not.toHaveBeenCalled();
    expect(mocks.carimbos).toBe(0);
    expect(data.enviados).toBe(0);
    expect(data.motivos.nao_contatar).toBe(1);
  });

  it("etiqueta num negócio do contato: não envia, não carimba e diz por quê", async () => {
    mocks.negocios = [{ id: "negocio-1" }];
    const { data } = await (await GET(pedido())).json();
    expect(mocks.enviar).not.toHaveBeenCalled();
    expect(mocks.carimbos).toBe(0);
    expect(data.motivos.nao_contatar).toBe(1);
  });

  it("o lembrete chega à porta marcado como envio automático (a porta relê no último corte)", async () => {
    await GET(pedido());
    expect(mocks.enviar.mock.calls[0]?.[1]).toMatchObject({ c01EnvioAutomatico: true });
  });

  it("etiqueta entra durante o espaçamento: a porta recusa e a rodada conta nao_contatar, não erro", async () => {
    mocks.enviar.mockImplementation(async () => {
      throw new ApiError(403, "forbidden", { motivo: "nao_contatar" }, "req-1");
    });
    const { data } = await (await GET(pedido())).json();
    expect(data.enviados).toBe(0);
    expect(data.motivos.nao_contatar).toBe(1);
    expect(data.motivos.erro_no_envio).toBeUndefined();
  });

  it("leitura do negócio falha: não envia nem carimba (a rodada seguinte tenta de novo)", async () => {
    mocks.erroNoNegocio = { message: "timeout" };
    const { data } = await (await GET(pedido())).json();
    expect(mocks.enviar).not.toHaveBeenCalled();
    expect(mocks.carimbos).toBe(0);
    expect(data.motivos.nao_contatar_leitura_falhou).toBe(1);
  });
});
