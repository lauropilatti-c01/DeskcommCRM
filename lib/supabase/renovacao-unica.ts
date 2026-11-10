/**
 * Renovação única da sessão no servidor (C01, auth-429).
 *
 * O cookie da sessão é httpOnly: quem renova é o servidor, e cada pedido cria o
 * seu cliente Supabase. A proteção do SDK contra renovação dupla vale só dentro
 * de um cliente. Um navegador que volta depois de mais de 1 hora dispara
 * dezenas de pedidos com o mesmo refresh token, e cada um renovava sozinho.
 * Todos saem do mesmo IP, e o Supabase recusa acima de uma rajada de 30 por IP
 * (429 `over_request_rate_limit`). Quem caía nessa recusa era tratado como
 * deslogado.
 *
 * Aqui, renovações com o MESMO refresh token, em voo ou concluídas há menos de
 * `JANELA_MS`, dividem uma só chamada: cada pedido recebe uma cópia da mesma
 * resposta. Dentro do reuso de 10 s do Supabase, essa resposta é a mesma que
 * cada pedido receberia sozinho, então nada muda na autenticação, na rotação
 * nem nos cookies.
 * - A chave é o SHA-256 do token, nunca o token.
 * - Resposta de erro não fica guardada depois que a chamada termina.
 * - Qualquer outro pedido passa intacto.
 * - O estado fica em `globalThis` para o `proxy.ts` e as rotas do mesmo
 *   processo dividirem o cache.
 */

const JANELA_MS = 5_000; // abaixo dos 10 s de reuso do refresh token no Supabase
const CHAVE = Symbol.for("deskcomm.c01.renovacaoUnica");

type Copia = { status: number; statusText: string; headers: [string, string][]; corpo: ArrayBuffer };
type Entrada = { resposta: Promise<Copia>; ate: number | null }; // null = ainda em voo

function emAndamento(): Map<string, Entrada> {
  const g = globalThis as unknown as Record<symbol, Map<string, Entrada> | undefined>;
  return (g[CHAVE] ??= new Map());
}

function urlDe(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

async function chaveDaRenovacao(input: RequestInfo | URL, init?: RequestInit): Promise<string | null> {
  const url = urlDe(input);
  if ((init?.method ?? "GET").toUpperCase() !== "POST" || typeof init?.body !== "string") return null;
  if (!/\/auth\/v1\/token\?(?:.*&)?grant_type=refresh_token(?:&|$)/.test(url)) return null;
  let token: unknown;
  try {
    token = (JSON.parse(init.body) as { refresh_token?: unknown }).refresh_token;
  } catch {
    return null;
  }
  if (typeof token !== "string" || !token) return null;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return `${url} ${Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const SEM_CORPO = new Set([101, 204, 205, 304]);

export function renovacaoUnica(transporte: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const chave = await chaveDaRenovacao(input, init);
    if (!chave) return transporte(input, init);

    const mapa = emAndamento();
    const agora = Date.now();
    for (const [c, e] of mapa) if (e.ate !== null && e.ate <= agora) mapa.delete(c);

    let entrada = mapa.get(chave);
    if (!entrada) {
      const resposta = transporte(input, init).then(async (r) => ({
        status: r.status,
        statusText: r.statusText,
        headers: [...r.headers],
        corpo: await r.arrayBuffer(),
      }));
      const nova: Entrada = { resposta, ate: null };
      mapa.set(chave, nova);
      resposta.then(
        (c) => {
          if (c.status >= 200 && c.status < 300) nova.ate = Date.now() + JANELA_MS;
          else if (mapa.get(chave) === nova) mapa.delete(chave);
        },
        () => {
          if (mapa.get(chave) === nova) mapa.delete(chave);
        },
      );
      entrada = nova;
    }

    const c = await entrada.resposta;
    return new Response(SEM_CORPO.has(c.status) ? null : c.corpo.slice(0), {
      status: c.status,
      statusText: c.statusText,
      headers: c.headers,
    });
  };
}
