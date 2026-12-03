/**
 * Opt-out detection.
 *
 * WhatsApp and the DPDP rules both expect a stop request to be honoured, so the
 * match is deliberately conservative: a booking "cancel" must not silence the
 * bot, but "cancel messages" must. Pure so it can be evaluated directly.
 */

const EXACT = /^(stop|stop all|stopall|unsubscribe|opt\s*-?\s*out|end messages?)$/i;

const PHRASES = [
  /\b(don'?t|do not|never)\s+(message|text|contact|message me|text me|contact me)\b/i,
  /\bstop\s+(messaging|texting|contacting)\s+me\b/i,
  /\b(no more messages|remove me from (this|the) list)\b/i,
  /\b(message|text)\s+(mat|na)\s+(bhejo|bhejna|karo)\b/i,
  /\b(band|bnd)\s+karo\b/i,
];

export function isOptOut(text: string | null | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed || trimmed.length > 80) return false;
  if (EXACT.test(trimmed)) return true;
  return PHRASES.some((pattern) => pattern.test(trimmed));
}
