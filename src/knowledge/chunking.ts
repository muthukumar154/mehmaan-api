/**
 * Deterministic markdown chunking for the knowledge base.
 *
 * Hotel documents are short, heading-structured markdown. The chunker keeps
 * headings as a path on every chunk so a retrieved fragment is still
 * self-describing ("Policies > Cancellation" rather than "48 hours before"),
 * packs paragraphs up to a character budget, and never drops content.
 *
 * Pure and synchronous: the same input always yields the same chunks, which is
 * what makes re-ingestion idempotent and the eval expectations stable.
 */

import { createHash } from 'node:crypto';

export interface Chunk {
  index: number;
  content: string;
  headingPath: string | null;
}

export interface ChunkOptions {
  /** Soft target; a chunk is closed once adding another paragraph would exceed this. */
  maxChars?: number;
  /** Chunks below this size are merged into the previous chunk when it fits. */
  minChars?: number;
}

const DEFAULTS: Required<ChunkOptions> = { maxChars: 1_200, minChars: 200 };

interface Section {
  headingPath: string | null;
  paragraphs: string[];
}

interface Heading {
  level: number;
  text: string;
}

const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
/** Sentence enders, including Devanagari danda. */
const SENTENCE_PATTERN = /[^.!?।]+[.!?।]*\s*/g;

function normalise(body: string): string {
  return body
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[ \u00a0]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Splits markdown into sections, tracking a heading path per section. */
function splitSections(body: string): Section[] {
  const lines = body.split('\n');
  const sections: Section[] = [];
  const stack: Heading[] = [];

  let current: Section = { headingPath: null, paragraphs: [] };
  let buffer: string[] = [];

  const flushText = (): void => {
    const text = buffer.join('\n').trim();
    buffer = [];
    if (!text) return;
    for (const paragraph of text.split(/\n{2,}/)) {
      const trimmed = paragraph.trim();
      if (trimmed) current.paragraphs.push(trimmed);
    }
  };

  const flushSection = (): void => {
    flushText();
    if (current.paragraphs.length) sections.push(current);
    current = {
      headingPath: stack.length ? stack.map((heading) => heading.text).join(' > ') : null,
      paragraphs: [],
    };
  };

  for (const line of lines) {
    const heading = HEADING_PATTERN.exec(line);
    if (!heading) {
      buffer.push(line);
      continue;
    }

    flushSection();

    const level = heading[1].length;
    const text = heading[2].trim();
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text });

    // Recompute the path now that the stack changed; the next section inherits it.
    current.headingPath = stack.map((entry) => entry.text).join(' > ');
  }

  flushSection();
  return sections;
}

/** Splits text that is longer than one chunk into sentence-aligned pieces. */
function splitLongText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const pieces: string[] = [];
  let buffer = '';

  for (const sentence of text.match(SENTENCE_PATTERN) ?? [text]) {
    if (sentence.length > maxChars) {
      if (buffer.trim()) pieces.push(buffer.trim());
      buffer = '';
      pieces.push(...hardSplit(sentence, maxChars));
      continue;
    }

    if (buffer && buffer.length + sentence.length > maxChars) {
      pieces.push(buffer.trim());
      buffer = '';
    }
    buffer += sentence;
  }

  if (buffer.trim()) pieces.push(buffer.trim());
  return pieces;
}

/** Last resort for a single unbroken run (a URL, a wall of text). */
function hardSplit(text: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    let end = Math.min(cursor + maxChars, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > cursor + maxChars / 2) end = space;
    }
    pieces.push(text.slice(cursor, end).trim());
    cursor = end;
  }

  return pieces.filter(Boolean);
}

function withHeading(headingPath: string | null, text: string): string {
  return headingPath ? `${headingPath}\n${text}` : text;
}

export function chunkMarkdown(body: string, options: ChunkOptions = {}): Chunk[] {
  const { maxChars, minChars } = { ...DEFAULTS, ...options };
  if (maxChars < 100) throw new Error('maxChars must be at least 100.');

  const sections = splitSections(normalise(body));
  const chunks: Chunk[] = [];

  for (const section of sections) {
    const budget = maxChars - (section.headingPath ? section.headingPath.length + 1 : 0);
    const limit = Math.max(100, budget);

    let current = '';
    const flush = (): void => {
      const text = current.trim();
      current = '';
      if (!text) return;
      chunks.push({
        index: chunks.length,
        content: withHeading(section.headingPath, text),
        headingPath: section.headingPath,
      });
    };

    for (const paragraph of section.paragraphs) {
      for (const piece of splitLongText(paragraph, limit)) {
        if (!current) {
          current = piece;
          continue;
        }
        if (current.length + 2 + piece.length <= limit) {
          current = `${current}\n\n${piece}`;
          continue;
        }
        flush();
        current = piece;
      }
    }
    flush();

    // A short trailing chunk (usually a one-line answer) reads better merged
    // into its neighbour than standing alone in the index.
    const last = chunks[chunks.length - 1];
    const previous = chunks[chunks.length - 2];
    if (
      last &&
      previous &&
      last.headingPath === previous.headingPath &&
      last.content.length < minChars &&
      previous.content.length + 2 + last.content.length <=
        maxChars + (section.headingPath ? section.headingPath.length + 1 : 0)
    ) {
      previous.content = `${previous.content}\n\n${last.content}`;
      chunks.pop();
    }
  }

  return chunks.map((chunk, index) => ({ ...chunk, index }));
}

/** Hash of everything that affects chunk content; drives idempotent re-ingest. */
export function chunkFingerprint(title: string, body: string): string {
  return createHash('sha256')
    .update(title.trim())
    .update('\u0000')
    .update(body.trim())
    .digest('hex');
}
