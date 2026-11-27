/** JSON com as chaves em ordem: dois pedidos iguais dão o mesmo texto. */
export function canonico(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonico).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonico((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** A prévia do modelo como texto estável, para guardar no pedido e comparar no disparo. */
export const conteudoDoModelo = (previa: unknown): string => canonico(previa);
