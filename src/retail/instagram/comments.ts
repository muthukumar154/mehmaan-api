import type { ShopProduct } from '../products/products.service';
import { replyLanguage, type Lang } from '../language';
import { cardText, isSoldOut, say, stockLine, title } from '../replies';
import { understand, type Understood } from '../understand';

/**
 * Comments under a shop's post. A question about the product gets the answer
 * by private DM and a short public reply; praise, tags and chatter are left
 * alone, so the shop never looks like a bot under its own posts. Pure.
 */

/** Meta allows one private reply per comment, within a week. */
export const PRIVATE_REPLY_DAYS = 7;

/** Comment words that mean "tell me more", besides what understand() reads. */
const ASKS =
  /\b(?:dm|pm|inbox|details?|detail pls|info|interested|intrested|link|order|pp|pls price|price pls|how much|kitne ka|kitna|kitne|evvalo|evlo|evvalavu|evalo|enna vilai|vilai|rate|cost|avl|available|availability|stock|size|sizes|colou?rs?|shipping|cod|delivery)\b/i;
const MENTION = /@[\w.]+/g;

export function commentAsks(text: string | null | undefined): Understood | null {
  const words = (text ?? '').replace(MENTION, ' ').trim();
  if (!/\p{L}/u.test(words) && !words.includes('?')) return null; // emojis, tags
  const asked = understand(words);
  const product =
    asked.price ||
    asked.stock ||
    asked.sizes ||
    asked.colours ||
    asked.photos ||
    asked.size !== null ||
    asked.colour !== null ||
    asked.measurement !== null ||
    asked.policy;
  if (product || ASKS.test(words)) return asked;
  // "Is this cotton?" and other short questions are still questions.
  if (words.includes('?') && words.split(/\s+/).length <= 8 && !asked.closing) return asked;
  return null;
}

const INVITE: Record<Lang, string> = {
  en: 'Reply here with your size to order, or ask me anything.',
  hinglish: 'Order ke liye apna size yahin bhejiye, ya kuch bhi poochiye.',
  tanglish: 'Order panna unga size inga anuppunga, illa edhu venumnalum kelunga.',
};

const PUBLIC: Record<Lang, string> = {
  en: 'Sent you a DM 😊',
  hinglish: 'Aapko DM kiya hai 😊',
  tanglish: 'Ungaluku DM pannirukom 😊',
};

export interface CommentReply {
  lang: Lang;
  /** The private DM. */
  text: string;
  /** Under the comment, for everyone to see. Never the price. */
  publicText: string;
}

/** What the customer is sent for a question on a post of this product. */
export function commentReply(
  product: ShopProduct,
  comment: string,
  asked: Understood,
  shopName: string,
): CommentReply {
  const lang = replyLanguage(comment);
  const t = say(lang);
  const lines: string[] = [];
  if (isSoldOut(product)) {
    lines.push(t.soldOut(title(product)), t.willCheck(shopName));
  } else {
    if (asked.size || asked.colour) lines.push(stockLine(product, asked, lang));
    lines.push(cardText(product, lang), INVITE[lang]);
  }
  return { lang, text: lines.join('\n\n'), publicText: PUBLIC[lang] };
}
