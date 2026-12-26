/**
 * Ids of the buttons on product cards. They carry the product's code, so a tap
 * on an old card still means that card's product: Instagram does not say which
 * message was tapped.
 */
export type ProductChoice = 'order' | 'sizes' | 'shop' | 'show';

const PREFIX = 'rp';

export function productChoiceId(choice: ProductChoice, code: string): string {
  return `${PREFIX}:${choice}:${code}`;
}

/** What the customer would have typed, or null for any other button. */
export function productChoiceText(id: string): string | null {
  const match = /^rp:(order|sizes|shop|show):(.{1,40})$/.exec(id);
  if (!match) return null;
  const [, choice, code] = match;
  if (choice === 'shop') return 'Talk to shop';
  if (choice === 'order') return `Order ${code}`;
  return choice === 'sizes' ? `Sizes ${code}` : code;
}
