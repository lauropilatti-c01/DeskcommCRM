/**
 * auth-429 (C01, 10/11/2026): pedidos simultâneos com a sessão vencida não podem
 * virar uma renovação cada um no Supabase.
 *
 * Medido na produção (log do gateway do Supabase hospedado, 03/11 a 10/11): 390
 * respostas 429 `over_request_rate_limit`, todas em `POST /auth/v1/token`. Elas
 * vieram em 14 rajadas de 40 a 97 renovações em 2 a 3 segundos, de uma pessoa só,
 * saindo do IP da VPS. O limite do Supabase é uma rajada de 30 por IP. Os pedidos
 * acima dela foram tratados como deslogados.
 *
 * A causa: o cookie da sessão é httpOnly, então quem renova é o servidor, e cada
 * pedido cria o seu cliente (`createClient` aqui, `createServerClient` no
 * `proxy.ts`). A proteção do SDK contra renovação dupla vale só dentro de um
 * cliente. Um navegador que volta depois de mais de 1 hora (o `jwt_exp`) dispara
 * dezenas de pedidos, e cada um renova.
 *
 * O teste usa o cliente REAL de servidor com o `fetch` global trocado.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Ssr from "@supabase/ssr";

import { createClient } from "./server";

const V = vi.hoisted(() => ({
  PUBLICA: "https://abcxyz.supabase.co",
  cookie: "",
}));

// O nome do cookie de sessão vem do próprio server.ts, lido quando ele cria o cliente.
vi.mock("@supabase/ssr", async (importOriginal) => {
  const real = await importOriginal<typeof Ssr>();
  const createServerClient = (...args: Parameters<typeof real.createServerClient>) => {
    V.cookie = args[2].cookieOptions?.name ?? "";
    return real.createServerClient(...args);
  };
  return { ...real, createServerClient: createServerClient as typeof real.createServerClient };
});

vi.mock("@/lib/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: V.PUBLICA,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key-de-teste",
    NEXT_PUBLIC_APP_URL: "https://crm.exemplo.com",
  },
}));

const b64url = (s: string) => Buffer.from(s).toString("base64url");
const jwt = (exp: number) =>
  [
    b64url(JSON.stringify({ alg: "HS256", typ: "JWT" })),
    b64url(JSON.stringify({ sub: "u-1", role: "authenticated", session_id: "s-1", exp, iat: exp - 3600 })),
    "assinatura",
  ].join(".");
const agora = () => Math.floor(Date.now() / 1000);
const usuario = { id: "u-1", aud: "authenticated", role: "authenticated", email: "pessoa@exemplo.com" };

/** O que o @supabase/ssr grava no cookie: `base64-` + JSON da sessão em base64url. */
function sessaoVencida() {
  const venceu = agora() - 60;
  const sessao = {
    access_token: jwt(venceu),
    token_type: "bearer",
    expires_in: 3600,
    expires_at: venceu,
    refresh_token: "refresh-antigo",
    user: usuario,
  };
  return `base64-${b64url(JSON.stringify(sessao))}`;
}

let sessao = sessaoVencida();
vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [{ name: V.cookie, value: sessao }], set: () => {}, delete: () => {} }),
}));

const renovacoes: string[] = [];
const fetchOriginal = globalThis.fetch;

beforeEach(() => {
  sessao = sessaoVencida();
  renovacoes.length = 0;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(`${V.PUBLICA}/auth/v1/token`)) {
      renovacoes.push(String(init?.body ?? ""));
      await new Promise((r) => setTimeout(r, 20)); // a renovação leva tempo; os outros pedidos chegam antes
      const exp = agora() + 3600;
      return Response.json({
        access_token: jwt(exp),
        token_type: "bearer",
        expires_in: 3600,
        expires_at: exp,
        refresh_token: "refresh-novo",
        user: usuario,
      });
    }
    if (url.startsWith(`${V.PUBLICA}/auth/v1/user`)) return Response.json(usuario);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = fetchOriginal;
});

describe("renovação de sessão com pedidos simultâneos (auth-429)", () => {
  it("40 pedidos ao mesmo tempo com a sessão vencida: todos autenticam e o Supabase recebe no máximo 2 renovações", async () => {
    const respostas = await Promise.all(
      Array.from({ length: 40 }, async () => (await createClient()).auth.getUser()),
    );

    expect(V.cookie).not.toBe("");
    expect(respostas.every((r) => r.data.user?.id === "u-1" && !r.error)).toBe(true);
    expect(renovacoes.every((corpo) => corpo.includes("refresh-antigo"))).toBe(true);
    expect(renovacoes.length).toBeLessThanOrEqual(2);
  });
});
