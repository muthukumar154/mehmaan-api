import { inferIntent, isGreeting } from '../common/intents';
import type { CompletionRequest } from './model.service';

/**
 * Deterministic stand-in for a chat model.
 *
 * Used when no provider key is configured in development, and by the eval suite
 * so orchestration can be tested without network calls or non-determinism. It
 * is deliberately dumb: it echoes the most relevant knowledge-base sentence and
 * escalates when there is nothing to echo. It must never serve real guests, and
 * the model service refuses it in production.
 */

const GREETING_REPLY = 'Hello! How can I help you today?';
const NO_CONTEXT_REPLY =
  "I don't have that detail to hand. I'll confirm with the hotel team and get back to you shortly.";
const ESCALATION_REPLY =
  "I'm sorry about that. I've flagged this for the hotel team and someone will follow up with you shortly.";

const MAX_REPLY_CHARS = 600;

/** Must match ROUTER_MARKER in agent/orchestrator/router.ts. */
const ROUTER_MARKER = 'ROUTER CLASSIFIER';
/** Must match VERIFIER_MARKER in agent/orchestrator/verifier.ts. */
const VERIFIER_MARKER = 'GROUNDING VERIFIER';
/** Must match SHOP_ANSWER_MARKER in src/retail/shop-answer.ts. */
const SHOP_ANSWER_MARKER = 'SHOP ASSISTANT';
/** Must match PHOTO_MARKER in src/retail/products/photo-details.ts. */
const PHOTO_MARKER = 'PRODUCT PHOTO';
/** Must match JUDGE_MARKER in src/agent/judge.ts. */
const JUDGE_MARKER = 'REPLY JUDGE';

export function fakeCompletion(request: CompletionRequest): string {
  const guestMessage = latestGuestMessage(request.messages);
  const intent = inferIntent(guestMessage);

  // The QA replay grader: a handoff is unhelpful, an answer is helpful.
  if (request.system.startsWith(JUDGE_MARKER)) {
    const handoff = /team will (confirm|get back|share)/i.test(guestMessage);
    const hasStaff = !/STAFF ANSWER: (none)/.test(guestMessage);
    return JSON.stringify({
      correct: hasStaff ? (handoff ? 0 : 1) : null,
      grounded: 1,
      helpful: handoff ? 2 : 4,
      note: null,
    });
  }

  // The grounding verifier: a number in the reply that the material does not
  // contain is an unsupported claim; the revision drops that sentence.
  if (request.system.startsWith(VERIFIER_MARKER)) {
    const material = request.system.slice(request.system.lastIndexOf('\nMATERIAL\n'));
    const reply = guestMessage.replace(/^REPLY:\s*/, '');
    const sentencesWithClaims = (reply.match(/[^.!?]+[.!?]*/g) ?? []).filter((sentence) =>
      (sentence.match(/\d[\d,.:]*/g) ?? []).some((number) => !material.includes(number)),
    );
    if (!sentencesWithClaims.length) {
      return JSON.stringify({ unsupported: [], revisedReply: null });
    }
    const kept = (reply.match(/[^.!?]+[.!?]*/g) ?? [])
      .filter((sentence) => !sentencesWithClaims.includes(sentence))
      .join('')
      .trim();
    return JSON.stringify({
      unsupported: sentencesWithClaims.map((sentence) => sentence.trim()),
      revisedReply: `${kept ? `${kept} ` : ''}The hotel team will confirm that detail.`,
    });
  }

  // Product details from photos: the same kurti whatever the photo shows.
  if (request.system.startsWith(PHOTO_MARKER)) {
    return JSON.stringify({
      isProduct: true,
      type: 'kurti',
      name: 'Blue Floral Kurti',
      description: 'Blue kurti with a small white flower print.',
      colours: ['Blue'],
      details: { pattern: 'Floral print', sleeve: '3/4', fabric: 'Cotton' },
    });
  }

  // A shop's own information: the first line that shares a word with the question.
  if (request.system.startsWith(SHOP_ANSWER_MARKER)) {
    const material = request.system.slice(request.system.lastIndexOf('\nMATERIAL\n') + 10);
    const asked = guestMessage.toLowerCase().match(/\p{L}{3,}/gu) ?? [];
    const line = material
      .split('\n')
      .find(
        (text) => /[.!]$/.test(text.trim()) && asked.some((w) => text.toLowerCase().includes(w)),
      );
    return JSON.stringify({
      answered: line ? 'all' : 'none',
      reply: line ?? '',
      needsOwner: false,
    });
  }

  // The orchestrator's router: pick the agent that owns the keyword intent.
  if (request.system.startsWith(ROUTER_MARKER)) {
    const primary =
      intent === 'complaint'
        ? 'escalation'
        : intent === 'booking'
          ? 'booking'
          : intent === 'smalltalk'
            ? 'smalltalk'
            : 'info';
    return JSON.stringify({ primary, secondary: null, reason: 'fake keyword route' });
  }

  // The booking agent may cancel the guest's own enquiry when asked plainly.
  if (
    request.json &&
    request.system.includes('EXISTING ENQUIRY') &&
    /\bcancel\b/i.test(guestMessage)
  ) {
    return JSON.stringify({
      reply: 'Your enquiry is cancelled. Let me know if you would like to plan another stay.',
      intent: 'booking',
      confidence: 0.8,
      needsHuman: false,
      handoffReason: null,
      askedQuestion: null,
      inquiryAction: 'cancel',
    });
  }

  if (intent === 'complaint') {
    return request.json
      ? decision(ESCALATION_REPLY, intent, 0.4, true, 'guest_complaint')
      : ESCALATION_REPLY;
  }

  const notice = firstNotice(request.system);
  if (notice) {
    const reply = truncate(`${notice}`, MAX_REPLY_CHARS);
    return request.json ? decision(reply, intent, 0.7, false) : reply;
  }

  if (isGreeting(guestMessage)) {
    return request.json ? decision(GREETING_REPLY, intent, 0.9, false) : GREETING_REPLY;
  }

  const excerpt = firstExcerpt(request.system);
  if (!excerpt) {
    return request.json
      ? decision(NO_CONTEXT_REPLY, intent, 0.2, true, 'no_knowledge_match')
      : NO_CONTEXT_REPLY;
  }

  const reply = truncate(sentences(excerpt, 2), MAX_REPLY_CHARS);
  return request.json ? decision(reply, intent, 0.75, false) : reply;
}

function decision(
  reply: string,
  intent: string,
  confidence: number,
  needsHuman: boolean,
  handoffReason?: string,
): string {
  return JSON.stringify({
    reply,
    intent,
    confidence,
    needsHuman,
    handoffReason: handoffReason ?? null,
    askedQuestion: null,
  });
}

function latestGuestMessage(messages: CompletionRequest['messages']): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') return messages[index].content;
  }
  return '';
}

/**
 * Reads the first live notice from a rendered context block. Notices outrank
 * the knowledge base, so the fake model does the same.
 */
function firstNotice(system: string): string | null {
  const header = system.indexOf('CURRENT HOTEL NOTICES');
  if (header < 0) return null;
  // The notice block ends at the first blank line. Reading further would let a
  // bullet from an instruction section be mistaken for a live notice.
  const block = system.slice(header).split('\n\n')[0];
  const line = /^-\s+([^:]{2,80}):\s+(.+)$/m.exec(block);
  if (!line) return null;
  return `${line[1].trim()}: ${line[2].trim()}`;
}

/** First knowledge-base excerpt body, with the numbered title and heading path removed. */
function firstExcerpt(system: string): string | null {
  const header = system.indexOf('KNOWLEDGE BASE EXCERPTS:');
  if (header < 0) return null;

  const body = system.slice(header + 'KNOWLEDGE BASE EXCERPTS:'.length);
  const block = /(?:^|\n\n)\[1\]\s+[^\n]+\n([\s\S]*?)(?=\n\n\[\d+\]|$)/.exec(body.trim());
  if (!block) return null;

  const lines = block[1]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  // Drop the heading path ("Dining at Neem > Breakfast") that the chunker
  // prefixes; the answer sentence follows it.
  while (lines.length && / > /.test(lines[0])) lines.shift();

  const text = lines.join(' ').trim();
  return text || null;
}

function sentences(text: string, count: number): string {
  const matches = text.match(/[^.!?।]+[.!?।]+/g);
  if (!matches?.length) return text;
  return matches.slice(0, count).join(' ').trim();
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > max * 0.6 ? lastSpace : max).trim()}…`;
}
