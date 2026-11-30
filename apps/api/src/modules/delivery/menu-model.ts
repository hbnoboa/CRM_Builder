/**
 * Regras do cardapio em duas camadas (produto + lojas que vendem) usadas pela migracao das
 * centrais antigas e pela importacao do iFood: como reconhecer o mesmo produto em lojas
 * diferentes e qual preco vira o preco padrao.
 */

/** Texto comparavel: sem acento, sem diferenca de maiusculas e de espacos. */
export const norm = (v: unknown) => String(v ?? '')
  .normalize('NFD')
  .replace(/[̀-ͯ]/g, '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .trim();

/**
 * Chave para reconhecer o produto entre lojas: o codigo PDV quando existe (exato); sem ele,
 * nome + categoria. `exact` diz se veio do PDV (o nome so casa se nao houver duvida).
 */
export function matchKey(pdv: unknown, nome: unknown, categoria: unknown): { key: string; exact: boolean } {
  const code = norm(pdv);
  return code ? { key: `pdv:${code}`, exact: true } : { key: `nome:${norm(nome)}|${norm(categoria)}`, exact: false };
}

/** Valor mais comum (empate: o que apareceu primeiro). */
export function mostCommon<T>(values: T[], key: (v: T) => string = (v) => JSON.stringify(v)): T | undefined {
  const counts = new Map<string, { v: T; n: number; first: number }>();
  values.forEach((v, i) => {
    const k = key(v);
    const c = counts.get(k);
    if (c) c.n++;
    else counts.set(k, { v, n: 1, first: i });
  });
  let best: { v: T; n: number; first: number } | undefined;
  for (const c of counts.values()) if (!best || c.n > best.n || (c.n === best.n && c.first < best.first)) best = c;
  return best?.v;
}

const cents = (v: unknown) => Math.round((typeof v === 'number' ? v : Number(v)) * 100);

/** Preco da loja como fica gravado: vazio quando e igual ao padrao. */
export const storePrice = (price: number, standard: unknown) => (cents(price) === cents(standard) ? null : price);

/** Preco que a loja cobra: o proprio ou, vazio, o padrao do produto. */
export const effectivePrice = (line: Record<string, unknown>, product: Record<string, unknown>) => {
  const own = line.preco_loja;
  const v = own === null || own === undefined || own === '' ? product.preco : own;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};
