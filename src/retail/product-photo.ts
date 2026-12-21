import { isAvailable } from './products/product-types';
import type { ShopProduct } from './products/products.service';
import { inColour } from './replies';

export interface PhotoChoice {
  fileId: string;
  /** It shows, or may show, another colour than the one asked for. */
  otherColour: boolean;
}

/**
 * The photos to send, best first: the colour asked for, else the owner's
 * order. A photo without a mark is taken to show the first colour. Pure.
 */
export function photoChoices(product: ShopProduct, colour?: string | null): PhotoChoice[] {
  const key = (name: string) => name.trim().toLowerCase();
  const wanted = new Set(
    colour
      ? inColour(product.variants, colour)
          .filter(isAvailable)
          .map((variant) => key(variant.colour))
      : [],
  );
  const first = key(product.variants[0]?.colour ?? '');
  const marks = new Map(product.photoColours.map((mark) => [mark.fileId, key(mark.colour)]));
  const rank = ({ fileId, otherColour }: PhotoChoice) =>
    otherColour ? 2 : wanted.size && !marks.has(fileId) ? 1 : 0;
  return product.photoFileIds
    .map((fileId) => ({
      fileId,
      otherColour: wanted.size > 0 && !wanted.has(marks.get(fileId) ?? first),
    }))
    .sort((a, b) => rank(a) - rank(b));
}
