import { beforeEach, describe, expect, it, vi } from "vitest";

import { renovacaoUnica } from "./renovacao-unica";

const BASE = "https://abcxyz.supabase.co";
const RENOVAR = `${BASE}/auth/v1/token?grant_type=refresh_token`;
const corpo = (token: string) => JSON.stringify({ refresh_token: token });
const post = (body: string) => ({ method: "POST", body, headers: { "content-type": "application/json" } });

let chamadas: { url: string; body?: unknown }[] = [];
let responder: (url: string) => Response;

const transporte = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  chamadas.push({ url, body: init?.body });
  await new Promise((r) => setTimeout(r, 5));
  return responder(url);
}) as unknown as typeof fetch;

beforeEach(() => {
  delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("deskcomm.c01.renovacaoUnica")];
  chamadas = [];
  let n = 0;
  responder = () => Response.json({ access_token: `novo-${++n}`, refresh_token: "r2" });
});

describe("renovacaoUnica", () => {
  it("mesmo refresh token em paralelo: uma chamada, e cada pedido lê a resposta inteira", async () => {
    const f = renovacaoUnica(transporte);
    const respostas = await Promise.all(Array.from({ length: 40 }, () => f(RENOVAR, post(corpo("r1")))));
    const corpos = await Promise.all(respostas.map((r) => r.json()));
    expect(chamadas).toHaveLength(1);
    expect(corpos.every((c) => c.access_token === "novo-1")).toBe(true);
  });

  it("tokens diferentes não se misturam", async () => {
    const f = renovacaoUnica(transporte);
    const [a, b] = await Promise.all([f(RENOVAR, post(corpo("r1"))), f(RENOVAR, post(corpo("r9")))]);
    expect(chamadas).toHaveLength(2);
    expect((await a.json()).access_token).not.toBe((await b.json()).access_token);
  });

  it("dentro da janela reaproveita; depois dela renova de novo", async () => {
    const f = renovacaoUnica(transporte);
    await f(RENOVAR, post(corpo("r1")));
    await f(RENOVAR, post(corpo("r1")));
    expect(chamadas).toHaveLength(1);
    const agora = Date.now();
    const relogio = vi.spyOn(Date, "now").mockReturnValue(agora + 5_001);
    await f(RENOVAR, post(corpo("r1")));
    relogio.mockRestore();
    expect(chamadas).toHaveLength(2);
  });

  it("erro é dividido só enquanto está em voo; o pedido seguinte tenta de novo", async () => {
    responder = () => Response.json({ code: "over_request_rate_limit" }, { status: 429 });
    const f = renovacaoUnica(transporte);
    const em_voo = await Promise.all([f(RENOVAR, post(corpo("r1"))), f(RENOVAR, post(corpo("r1")))]);
    expect(em_voo.map((r) => r.status)).toEqual([429, 429]);
    expect(chamadas).toHaveLength(1);
    await f(RENOVAR, post(corpo("r1")));
    expect(chamadas).toHaveLength(2);
  });

  it("falha de rede não fica guardada", async () => {
    const f = renovacaoUnica(
      vi.fn(async () => {
        chamadas.push({ url: RENOVAR });
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    );
    await expect(f(RENOVAR, post(corpo("r1")))).rejects.toThrow("fetch failed");
    await expect(f(RENOVAR, post(corpo("r1")))).rejects.toThrow("fetch failed");
    expect(chamadas).toHaveLength(2);
  });

  it("o que não é renovação passa intacto, sempre", async () => {
    const f = renovacaoUnica(transporte);
    await f(`${BASE}/auth/v1/user`, { method: "GET" });
    await f(`${BASE}/auth/v1/user`, { method: "GET" });
    await f(`${BASE}/auth/v1/token?grant_type=password`, post(JSON.stringify({ email: "a@b.c", password: "x" })));
    await f(`${BASE}/auth/v1/token?grant_type=password`, post(JSON.stringify({ email: "a@b.c", password: "x" })));
    await f(RENOVAR, post("não é json"));
    await f(RENOVAR, post("não é json"));
    expect(chamadas).toHaveLength(6);
  });

  it("a chave guardada não é o token", async () => {
    const f = renovacaoUnica(transporte);
    await f(RENOVAR, post(corpo("segredo-do-token")));
    const mapa = (globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("deskcomm.c01.renovacaoUnica")];
    expect(mapa?.size).toBe(1);
    expect([...(mapa?.keys() ?? [])].some((k) => k.includes("segredo-do-token"))).toBe(false);
  });
});
