import { codeKeyOf } from './products/product-types';

/**
 * Finding the product a customer means: by its code, or by its exact name.
 * A wrong product is worse than a question, so two possible products count as
 * none. Pure.
 */
export interface Matchable {
  id: string;
  codeKey: string;
  name: string;
}

export interface ProductMatch<T> {
  /** One product; several when the customer wrote several codes. */
  products: T[];
  /** The message without the codes and names that were understood. */
  rest: string;
}

/** Lower-case words joined by single spaces, with a space at both ends. */
export function phrase(text: string): string {
  const words = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’]/g, '')
    .match(/[\p{L}\p{M}\p{N}]+/gu);
  return words ? ` ${words.join(' ')} ` : ' ';
}

/** "KUR101" also matches "kur 101", "Kur-101" and "#KUR101", never "KUR1011". */
function codePattern(codeKey: string): RegExp {
  const parts = codeKey.match(/[A-Z]+|\d+/g) ?? [];
  // "S 10" inside a sentence is not the code "S10": a gap needs a longer start.
  const gap = /^[A-Z]$/.test(parts[0] ?? '') ? '[-_]?' : '[\\s\\-_/.]{0,2}';
  return new RegExp(`(?<![A-Z0-9])${parts.join(gap)}(?![A-Z0-9])`, 'i');
}

export function matchProducts<T extends Matchable>(text: string, products: T[]): ProductMatch<T> {
  const squeezed = codeKeyOf(text);
  let rest = text;
  const byCode = products.filter((product) => {
    if (!squeezed.includes(product.codeKey)) return false;
    const pattern = codePattern(product.codeKey);
    if (!pattern.test(text)) return false;
    rest = rest.replace(pattern, ' ');
    return true;
  });
  if (byCode.length) return { products: byCode, rest };

  const message = phrase(text);
  const named = products
    .map((product) => ({ product, name: phrase(product.name) }))
    .filter(({ name }) => {
      if (name.trim().length < 3) return false;
      // One word ("Kurti") is only a name when it is the whole message.
      return name.trim().includes(' ') ? message.includes(name) : message === name;
    })
    .sort((a, b) => b.name.length - a.name.length);
  if (!named.length) return { products: [], rest: text };

  // "Dark Blue Kurti" also contains "Blue Kurti": the longest name is meant.
  const [best, ...others] = named;
  if (others.some(({ name }) => name === best.name || !best.name.includes(name))) {
    return { products: [], rest: text };
  }
  return { products: [best.product], rest: message.replace(best.name, ' ') };
}
