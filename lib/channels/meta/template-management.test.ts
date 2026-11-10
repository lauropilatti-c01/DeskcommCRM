import { afterEach, describe, expect, it, vi } from "vitest";

import { consultarNaMeta, criarNaMeta, redigir, validarRascunho, type ContaMeta, type RascunhoDeTexto } from "./template-management";

const CONTA: ContaMeta = {
  organizationId: "22222222-2222-4222-8222-222222222222",
  channelSessionId: "55555555-5555-4555-8555-555555555555",
  wabaId: "1234567890",
  token: "EAAtokendeteste0123456789abcdef",
  graphVersion: "v23.0",
};

const BOM: RascunhoDeTexto = {
  nome: "retomada_teste",
  idioma: "pt_BR",
  categoria: "MARKETING",
  corpo: "Oi {{1}}, a turma de {{2}} ainda tem vaga.",
  exemplos: ["Maria", "janeiro"],
};

const resposta = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
const lista = (...modelos: Array<Record<string, unknown>>) => resposta(200, { data: modelos });
const modelo = (nome: string, idioma: string, status = "APPROVED", components: unknown = [{ type: "BODY", text: "x" }]) => ({
  id: `id-${nome}-${idioma}`,
  name: nome,
  language: idioma,
  status,
  category: "MARKETING",
  components,
});

afterEach(() => vi.unstubAllGlobals());

function fetchEmSequencia(...passos: Array<Response | Error>) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    chamadas.push({ url, init });
    const p = passos.shift();
    if (!p) throw new Error("chamada a mais");
    if (p instanceof Error) throw p;
    return p;
  });
  vi.stubGlobal("fetch", f);
  return chamadas;
}

const posts = <T extends { init?: RequestInit }>(c: T[]) => c.filter((x) => x.init?.method === "POST");

describe("validarRascunho", () => {
  it("monta corpo com exemplos, cabeçalho e rodapé", () => {
    const v = validarRascunho({ ...BOM, cabecalho: "Turma nova", rodape: "Concurseiro Zero1" });
    expect(v).toEqual({
      ok: true,
      componentes: [
        { type: "HEADER", format: "TEXT", text: "Turma nova" },
        { type: "BODY", text: BOM.corpo, example: { body_text: [["Maria", "janeiro"]] } },
        { type: "FOOTER", text: "Concurseiro Zero1" },
      ],
    });
  });

  it("sem variável não manda exemplo", () => {
    expect(validarRascunho({ ...BOM, corpo: "Oi, tudo bem?", exemplos: [] })).toEqual({
      ok: true,
      componentes: [{ type: "BODY", text: "Oi, tudo bem?" }],
    });
  });

  it.each([
    ["nome com maiúscula", { nome: "Retomada" }, "nome"],
    ["nome com acento", { nome: "promoção" }, "nome"],
    ["variável no começo", { corpo: "{{1}}, a turma abriu.", exemplos: ["Maria"] }, "começo ou no fim"],
    ["variável no fim", { corpo: "A turma abriu, {{1}}", exemplos: ["Maria"] }, "começo ou no fim"],
    ["número pulado", { corpo: "Oi {{1}}, turma {{3}} aberta.", exemplos: ["a", "b"] }, "sem pular"],
    ["variável com nome", { corpo: "Oi {{nome}}, tudo bem?", exemplos: ["a"] }, "{{1}}"],
    ["exemplo faltando", { exemplos: ["Maria"] }, "exemplo"],
    ["exemplo vazio", { exemplos: ["Maria", " "] }, "vazio"],
    ["cabeçalho com variável", { cabecalho: "Oi {{1}}" }, "cabecalho"],
    ["rodapé longo", { rodape: "x".repeat(61) }, "rodape"],
    ["corpo longo", { corpo: "a ".repeat(520) + "{{1}} b {{2}} c", exemplos: ["x", "y"] }, "limite"],
    ["idioma fora do código", { idioma: "português" }, "idioma"],
  ])("recusa %s", (_caso, mudanca, trecho) => {
    const v = validarRascunho({ ...BOM, ...mudanca });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.erros.join(" | ")).toContain(trecho);
  });
});

describe("criarNaMeta", () => {
  const comp = (validarRascunho(BOM) as { componentes: Array<Record<string, unknown>> }).componentes;

  it("cria quando o par nome+idioma não existe, com o corpo exato", async () => {
    const c = fetchEmSequencia(lista(), resposta(200, { id: "987", status: "PENDING", category: "MARKETING" }));
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r).toEqual({ desfecho: "criado", id: "987", status: "PENDING", categoria: "MARKETING" });
    expect(posts(c)).toHaveLength(1);
    expect(posts(c)[0]!.url).toBe("https://graph.facebook.com/v23.0/1234567890/message_templates");
    expect(JSON.parse(String(posts(c)[0]!.init!.body))).toEqual({
      name: "retomada_teste",
      language: "pt_BR",
      category: "MARKETING",
      components: comp,
    });
    expect((posts(c)[0]!.init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${CONTA.token}`);
  });

  it("não duplica: o mesmo nome e idioma já na conta volta o estado sem enviar", async () => {
    const c = fetchEmSequencia(lista(modelo("retomada_teste", "pt_BR", "REJECTED")));
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r.desfecho).toBe("ja_existia");
    expect(r).toMatchObject({ status: "REJECTED", id: "id-retomada_teste-pt_BR", conteudoDiferente: true });
    expect(posts(c)).toHaveLength(0);
  });

  it("o filtro de nome da Meta não é exato: parecido ou outro idioma não conta como existente", async () => {
    const c = fetchEmSequencia(
      lista(modelo("retomada_teste_2", "pt_BR"), modelo("retomada_teste", "en_US")),
      resposta(200, { id: "988", status: "PENDING" }),
    );
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r.desfecho).toBe("criado");
    expect(posts(c)).toHaveLength(1);
  });

  it("recusa da Meta (4xx) volta a mensagem dela e não reconsulta", async () => {
    const c = fetchEmSequencia(
      lista(),
      resposta(400, { error: { message: "Invalid parameter", error_user_msg: "O texto tem variáveis demais." } }),
    );
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r).toEqual({ desfecho: "recusado_pela_meta", mensagem: "O texto tem variáveis demais. — Invalid parameter" });
    expect(c).toHaveLength(2);
  });

  it("rede caiu no envio e o modelo está na conta com o mesmo texto: criado, com a linha da Meta, sem repetir", async () => {
    const c = fetchEmSequencia(lista(), new Error("socket hang up"), lista(modelo("retomada_teste", "pt_BR", "PENDING", comp)));
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r).toMatchObject({ desfecho: "criado", status: "PENDING", linha: { name: "retomada_teste", components: comp } });
    expect(posts(c)).toHaveLength(1);
  });

  it("5xx e a conferência acha o nome com OUTRO texto: já existia, com o texto da Meta, sem alegar criação", async () => {
    const real = [{ type: "BODY", text: "Outro texto aprovado de outra operação." }];
    const c = fetchEmSequencia(lista(), resposta(500, { error: { message: "indisponível" } }), lista(modelo("retomada_teste", "pt_BR", "APPROVED", real)));
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r).toMatchObject({ desfecho: "ja_existia", conteudoDiferente: true, status: "APPROVED", linha: { components: real } });
    expect(posts(c)).toHaveLength(1);
  });

  it("5xx e o modelo não está na conta: não localizado (não afirma que não foi criado)", async () => {
    fetchEmSequencia(lista(), resposta(500, { error: { message: "boom" } }), lista());
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r.desfecho).toBe("nao_localizado");
    if (r.desfecho === "nao_localizado") expect(r.mensagem).toContain("ainda pode aparecer");
  });

  it("página com continuação sem o modelo não prova ausência: nada é enviado", async () => {
    const c = fetchEmSequencia(resposta(200, { data: [modelo("retomada_teste_x", "pt_BR")], paging: { next: "https://graph/next" } }));
    await expect(criarNaMeta(CONTA, BOM, comp)).rejects.toThrow(/paginada/);
    expect(posts(c)).toHaveLength(0);
  });

  it("envio e conferência falham: incerto (quem chama não repete)", async () => {
    fetchEmSequencia(lista(), new Error("timeout"), new Error("timeout de novo"));
    const r = await criarNaMeta(CONTA, BOM, comp);
    expect(r.desfecho).toBe("incerto");
  });

  it("a credencial refletida pela Meta não sai em nenhum caminho", async () => {
    const eco = { error: { message: `Invalid OAuth access token - ${CONTA.token}`, error_user_msg: `Bearer ${CONTA.token}` } };
    fetchEmSequencia(resposta(401, eco));
    await expect(criarNaMeta(CONTA, BOM, comp)).rejects.toThrow(/consulta_meta_401/);
    fetchEmSequencia(resposta(401, eco));
    await consultarNaMeta(CONTA, "x", "pt_BR").catch((e: Error) => expect(e.message).not.toContain(CONTA.token));
    fetchEmSequencia(lista(), resposta(400, eco));
    expect(JSON.stringify(await criarNaMeta(CONTA, BOM, comp))).not.toContain(CONTA.token);
    fetchEmSequencia(lista(), new Error(`falhou com ${CONTA.token}`), new Error(`de novo ?access_token=${CONTA.token}`));
    const incerto = await criarNaMeta(CONTA, BOM, comp);
    expect(incerto.desfecho).toBe("incerto");
    expect(JSON.stringify(incerto)).not.toContain(CONTA.token);
  });

  it("redigir tira a credencial conhecida, Bearer, parâmetros de token e tokens da Meta", () => {
    const s = redigir(`a ${CONTA.token} b Bearer xyz123 c ?access_token=abc&x=1 d EAAoutrotoken01234567890123`, CONTA.token);
    expect(s).toBe("a [credencial] b Bearer [credencial] c ?access_token=[credencial]&x=1 d [credencial]");
  });

  it("conta ilegível antes de criar: nada é enviado", async () => {
    const c = fetchEmSequencia(resposta(401, { error: { message: "token inválido" } }));
    await expect(criarNaMeta(CONTA, BOM, comp)).rejects.toThrow(/consulta_meta_401/);
    expect(posts(c)).toHaveLength(0);
  });
});
