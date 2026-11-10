/**
 * (C01) Criar um modelo de TEXTO no canal oficial da Meta (`meta_cloud`) e consultar o estado dele.
 *
 * O canal intermediado já cria pela tela (`graph-parceiro/templates.ts`); o oficial só listava e
 * sincronizava (`template-sync.ts`). Aqui entra a metade que faltava, no recorte mínimo: corpo com
 * variáveis posicionais `{{1}}`…, cabeçalho e rodapé de texto opcionais. Sem mídia, botão, edição nem
 * apagamento — esses têm regra própria da Meta e ficam para quando forem pedidos.
 *
 * ─── Não duplicar e não repetir às cegas ────────────────────────────────────
 *
 * A Meta identifica o modelo pelo par (nome, idioma). Antes de criar, a conta é consultada: se o par já
 * existe, nada é enviado e o estado dele volta. Se o envio falha sem resposta clara (rede, 5xx), a conta é
 * consultada de novo ANTES de dizer qualquer coisa: achou com o mesmo texto → foi criado; achou com outro
 * texto → já existia (o espelho guarda o que a Meta tem, não o rascunho); não achou → não localizado na
 * conferência (a Meta pode ainda mostrar depois); a consulta também falhou → `incerto`. Nos dois últimos,
 * quem chama não repete sem consultar o estado primeiro.
 *
 * Todo texto de erro que sai daqui passa por `redigir`: a Graph API pode devolver a credencial na mensagem.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { hashContract } from "./contract-hash";
import { graphBaseUrl } from "./graph-base";
import { templatesToRows, type MetaTemplateRow } from "./template-sync";

export const CATEGORIAS_DE_TEXTO = ["MARKETING", "UTILITY"] as const;
export type CategoriaDeTexto = (typeof CATEGORIAS_DE_TEXTO)[number];

/** Limites publicados pela Meta para modelo de texto. */
export const LIMITES = { nome: 512, corpo: 1024, cabecalho: 60, rodape: 60 } as const;

export interface RascunhoDeTexto {
  nome: string;
  idioma: string;
  categoria: CategoriaDeTexto;
  corpo: string;
  /** Um exemplo por variável do corpo, na ordem `{{1}}`, `{{2}}`… A Meta exige para revisar. */
  exemplos: string[];
  cabecalho?: string;
  rodape?: string;
}

export type Validacao =
  | { ok: true; componentes: Array<Record<string, unknown>> }
  | { ok: false; erros: string[] };

const VARIAVEL = /\{\{\s*([^}]*?)\s*\}\}/g;

/** Confere o rascunho como a Meta vai conferir, para a pessoa saber antes e não depois de dias. */
export function validarRascunho(r: RascunhoDeTexto): Validacao {
  const erros: string[] = [];
  if (!/^[a-z0-9_]+$/.test(r.nome) || r.nome.length > LIMITES.nome) {
    erros.push("nome: só letras minúsculas sem acento, números e _ (ex.: retomada_preco_petrobras)");
  }
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(r.idioma)) erros.push("idioma: código da Meta, ex.: pt_BR");
  const corpo = r.corpo.trim();
  if (corpo === "") erros.push("corpo: vazio");
  if (corpo.length > LIMITES.corpo) erros.push(`corpo: ${corpo.length} caracteres, o limite é ${LIMITES.corpo}`);

  const marcas = [...corpo.matchAll(VARIAVEL)].map((m) => m[1] ?? "");
  const numeros = marcas.map((m) => (/^\d+$/.test(m) ? Number(m) : NaN));
  if (numeros.some((n) => Number.isNaN(n))) erros.push("corpo: variável só no formato {{1}}, {{2}}…");
  const distintos = [...new Set(numeros.filter((n) => !Number.isNaN(n)))].sort((a, b) => a - b);
  if (distintos.some((n, i) => n !== i + 1)) erros.push("corpo: as variáveis começam em {{1}} e seguem sem pular número");
  if (/^\{\{/.test(corpo) || /\}\}$/.test(corpo)) erros.push("corpo: a Meta recusa variável no começo ou no fim do texto");
  if (r.exemplos.length !== distintos.length) {
    erros.push(`exemplos: o corpo tem ${distintos.length} variável(is) e vieram ${r.exemplos.length} exemplo(s)`);
  }
  if (r.exemplos.some((e) => e.trim() === "")) erros.push("exemplos: nenhum exemplo pode ficar vazio");

  for (const [campo, texto, limite] of [
    ["cabecalho", r.cabecalho, LIMITES.cabecalho],
    ["rodape", r.rodape, LIMITES.rodape],
  ] as const) {
    if (texto === undefined) continue;
    if (texto.trim() === "") erros.push(`${campo}: vazio; tire o campo se não quiser usar`);
    if (texto.length > limite) erros.push(`${campo}: ${texto.length} caracteres, o limite é ${limite}`);
    if (texto.includes("{{")) erros.push(`${campo}: sem variável nesta versão`);
  }
  if (erros.length > 0) return { ok: false, erros };

  const componentes: Array<Record<string, unknown>> = [];
  if (r.cabecalho !== undefined) componentes.push({ type: "HEADER", format: "TEXT", text: r.cabecalho });
  componentes.push(
    distintos.length > 0
      ? { type: "BODY", text: corpo, example: { body_text: [r.exemplos] } }
      : { type: "BODY", text: corpo },
  );
  if (r.rodape !== undefined) componentes.push({ type: "FOOTER", text: r.rodape });
  return { ok: true, componentes };
}

export interface ContaMeta {
  organizationId: string;
  channelSessionId: string;
  wabaId: string;
  /** Resolvido de fonte confiável (`resolveMetaCreds`), nunca dos argumentos. */
  token: string;
  graphVersion: string;
}

const CAMPOS = "id,name,language,status,category,parameter_format,rejected_reason,quality_score,components";

export interface ModeloNaMeta {
  id: string | null;
  linha: MetaTemplateRow;
}

/** Tira a credencial de um texto que vai sair do servidor (erro da Meta, de rede). */
export function redigir(texto: string, token: string): string {
  const semToken = token ? texto.split(token).join("[credencial]") : texto;
  return semToken
    .replace(/Bearer\s+[^\s"',]+/gi, "Bearer [credencial]")
    .replace(/(access_token|appsecret_proof|input_token)=[^&\s"']+/gi, "$1=[credencial]")
    .replace(/\bEAA[A-Za-z0-9]{20,}/g, "[credencial]");
}

const textoDoErro = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** O erro já redigido, para quem chama devolver à pessoa. */
export const erroRedigido = (err: unknown, conta: Pick<ContaMeta, "token">) => redigir(textoDoErro(err), conta.token);

/** O modelo (nome, idioma) como está agora na conta da Meta, ou `null` se não existe. Só lê. */
export async function consultarNaMeta(conta: ContaMeta, nome: string, idioma: string): Promise<ModeloNaMeta | null> {
  try {
    const url = `${graphBaseUrl(conta.graphVersion)}/${encodeURIComponent(conta.wabaId)}/message_templates?name=${encodeURIComponent(nome)}&limit=100&fields=${CAMPOS}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${conta.token}` } });
    const body = (await res.json().catch(() => null)) as { data?: Array<{ id?: unknown }>; paging?: { next?: unknown } } | null;
    if (!res.ok || !body) throw new Error(`consulta_meta_${res.status}: ${mensagemDaMeta(body)}`);
    // O filtro `name` da Meta não é exato: confere-se nome e idioma aqui.
    const linhas = templatesToRows(body, conta.organizationId, conta.wabaId);
    const i = linhas.findIndex((l) => l.name === nome && l.language === idioma);
    if (i >= 0) {
      const id = body.data?.[i]?.id;
      return { id: typeof id === "string" ? id : null, linha: linhas[i]! };
    }
    // Uma página com continuação não prova ausência.
    if (body.paging?.next) throw new Error("consulta_meta_paginada: mais de 100 modelos com nome parecido");
    return null;
  } catch (err) {
    throw new Error(erroRedigido(err, conta));
  }
}

/** Mesmo texto (cabeçalho, corpo, rodapé, botões), sem olhar os exemplos. */
export function mesmoConteudo(a: unknown, b: unknown): boolean {
  const chave = (c: unknown) =>
    (Array.isArray(c) ? c : [])
      .map((x: { type?: unknown; format?: unknown; text?: unknown; buttons?: unknown }) =>
        JSON.stringify([String(x.type ?? "").toUpperCase(), String(x.format ?? "").toUpperCase(), x.text ?? null, x.buttons ?? null]),
      )
      .sort()
      .join("\n");
  return chave(a) === chave(b);
}

export type ResultadoDaCriacao =
  /** `linha` vem quando a criação foi confirmada pela consulta (a linha é a da Meta, não o rascunho). */
  | { desfecho: "criado"; id: string | null; status: string; categoria: string | null; linha?: MetaTemplateRow }
  | {
      desfecho: "ja_existia";
      id: string | null;
      status: string;
      categoria: string | null;
      motivoDaRecusa: string | null;
      linha: MetaTemplateRow;
      conteudoDiferente: boolean;
    }
  | { desfecho: "recusado_pela_meta"; mensagem: string }
  | { desfecho: "nao_localizado"; mensagem: string }
  | { desfecho: "incerto"; mensagem: string };

function jaExistia(antes: ModeloNaMeta, componentes: unknown): ResultadoDaCriacao {
  return {
    desfecho: "ja_existia",
    id: antes.id,
    status: antes.linha.status,
    categoria: antes.linha.category,
    motivoDaRecusa: antes.linha.rejected_reason,
    linha: antes.linha,
    conteudoDiferente: !mesmoConteudo(antes.linha.components, componentes),
  };
}

/**
 * Envia o rascunho JÁ VALIDADO. Quem chama confere a autorização antes; aqui só a regra da Meta.
 * `componentes` vem de `validarRascunho`.
 */
export async function criarNaMeta(
  conta: ContaMeta,
  r: Pick<RascunhoDeTexto, "nome" | "idioma" | "categoria">,
  componentes: Array<Record<string, unknown>>,
): Promise<ResultadoDaCriacao> {
  const antes = await consultarNaMeta(conta, r.nome, r.idioma);
  if (antes) return jaExistia(antes, componentes);

  let res: Response;
  let body: Record<string, unknown> | null;
  try {
    res = await fetch(`${graphBaseUrl(conta.graphVersion)}/${encodeURIComponent(conta.wabaId)}/message_templates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conta.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: r.nome, language: r.idioma, category: r.categoria, components: componentes }),
    });
    body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  } catch (err) {
    return reconciliar(conta, r, componentes, `rede: ${erroRedigido(err, conta)}`);
  }

  if (res.ok && body && typeof body.id === "string") {
    return {
      desfecho: "criado",
      id: body.id,
      status: typeof body.status === "string" ? body.status : "PENDING",
      categoria: typeof body.category === "string" ? body.category : r.categoria,
    };
  }
  // 4xx com erro da Meta: ela leu e recusou (nome, texto, categoria). Não foi criado.
  if (res.status >= 400 && res.status < 500 && body?.error) {
    return { desfecho: "recusado_pela_meta", mensagem: redigir(mensagemDaMeta(body), conta.token) };
  }
  return reconciliar(conta, r, componentes, redigir(`resposta ${res.status}: ${mensagemDaMeta(body)}`, conta.token));
}

async function reconciliar(
  conta: ContaMeta,
  r: Pick<RascunhoDeTexto, "nome" | "idioma" | "categoria">,
  componentes: unknown,
  causa: string,
): Promise<ResultadoDaCriacao> {
  try {
    const depois = await consultarNaMeta(conta, r.nome, r.idioma);
    if (!depois) {
      return {
        desfecho: "nao_localizado",
        mensagem: `A Meta não confirmou (${causa}) e o modelo não foi localizado na conferência; ele ainda pode aparecer.`,
      };
    }
    // Outro texto com o mesmo nome e idioma: não é o rascunho (outra criação, ou a Meta mostrou tarde).
    if (!mesmoConteudo(depois.linha.components, componentes)) return jaExistia(depois, componentes);
    return { desfecho: "criado", id: depois.id, status: depois.linha.status, categoria: depois.linha.category, linha: depois.linha };
  } catch (err) {
    return {
      desfecho: "incerto",
      mensagem: `A Meta não confirmou (${causa}) e a conferência também falhou (${erroRedigido(err, conta)}).`,
    };
  }
}

/** A linha do espelho para o modelo recém-criado, para aparecer na lista e na tela antes da sincronização. */
export function linhaDoEspelho(
  conta: ContaMeta,
  r: Pick<RascunhoDeTexto, "nome" | "idioma">,
  componentes: unknown[],
  status: string,
  categoria: string | null,
): MetaTemplateRow & { channel_session_id: string } {
  return {
    organization_id: conta.organizationId,
    channel_session_id: conta.channelSessionId,
    waba_id: conta.wabaId,
    name: r.nome,
    language: r.idioma,
    status,
    category: categoria,
    rejected_reason: null,
    quality_score: null,
    components: componentes,
    contract_hash: hashContract(componentes, "POSITIONAL"),
    parameter_format: "POSITIONAL",
  };
}

export async function gravarNoEspelho(
  admin: SupabaseClient,
  linha: MetaTemplateRow & { channel_session_id: string },
): Promise<string | null> {
  const agora = new Date().toISOString();
  const { error } = await admin
    .from("meta_templates")
    .upsert({ ...linha, synced_at: agora, updated_at: agora }, { onConflict: "organization_id,waba_id,name,language" });
  return error ? error.message : null;
}

function mensagemDaMeta(body: unknown): string {
  const e = (body as { error?: Record<string, unknown> } | null)?.error;
  if (!e) return "sem detalhe";
  const partes = [e.error_user_title, e.error_user_msg, e.message].filter((p): p is string => typeof p === "string" && p !== "");
  return (partes.join(" — ") || "sem detalhe").slice(0, 500);
}
