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

/**
 * Bump whenever a change here alters chunk boundaries or content. Ingestion
 * stores it on each source and re-chunks a source whose version differs, so a
 * chunker fix reaches existing knowledge on the next save or `kb:reindex`.
 *
 * v2: table-aware splitting, setext and bold-line headings, fenced code
 * ignored for headings, capped heading paths.
 */
export const CHUNKER_VERSION = 2;

/** Longest heading path prefixed to a chunk; longer paths keep first and last. */
export const MAX_HEADING_PATH_CHARS = 120;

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

interface Block {
  text: string;
  /** A markdown table: split between rows only, header repeated. */
  table: boolean;
}

interface Section {
  headingPath: string | null;
  paragraphs: Block[];
}

interface Heading {
  level: number;
  text: string;
  /** A whole-line bold label; siblings replace each other, real headings own them. */
  bold: boolean;
}

const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)\s*$/;
/** A line that is nothing but bold text, e.g. `**Deluxe Room**` or `__Spa__:`. */
const BOLD_LINE = /^\s*(\*\*|__)(?![*_\s])(.+?)(?<!\s)\1\s*:?\s*$/;
const FENCE = /^\s*(```|~~~)/;
const TABLE_ROW = /^\s*\|/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
/** Headings are labels; anything longer is a sentence that happens to be bold. */
const MAX_HEADING_CHARS = 80;
/** Sentence enders, including Devanagari danda. */
const SENTENCE_PATTERN = /[^.!?।]+[.!?।]*\s*/g;

/** Joins a heading stack, shortening long paths to "First > … > Last". */
export function formatHeadingPath(texts: string[]): string | null {
  if (!texts.length) return null;
  const full = texts.join(' > ');
  if (full.length <= MAX_HEADING_PATH_CHARS) return full;

  const clip = (text: string, max: number): string =>
    text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;

  if (texts.length === 1) return clip(texts[0], MAX_HEADING_PATH_CHARS);

  const first = clip(texts[0], 40);
  const joiner = ' > … > ';
  const last = clip(texts[texts.length - 1], MAX_HEADING_PATH_CHARS - first.length - joiner.length);
  return `${first}${joiner}${last}`;
}

/** Splits a blank-line paragraph into alternating text and table blocks. */
function splitBlocks(paragraph: string): Block[] {
  const blocks: Block[] = [];
  let lines: string[] = [];
  let table = false;

  const push = (): void => {
    const text = lines.join('\n').trim();
    if (text) blocks.push({ text, table });
    lines = [];
  };

  for (const line of paragraph.split('\n')) {
    const isRow = TABLE_ROW.test(line);
    if (lines.length && isRow !== table) push();
    table = isRow;
    lines.push(line);
  }
  push();
  return blocks;
}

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

  const path = (): string | null => formatHeadingPath(stack.map((heading) => heading.text));

  const flushText = (): void => {
    const text = buffer.join('\n').trim();
    buffer = [];
    if (!text) return;
    for (const paragraph of text.split(/\n{2,}/)) {
      const trimmed = paragraph.trim();
      if (trimmed) current.paragraphs.push(...splitBlocks(trimmed));
    }
  };

  const openHeading = (level: number, text: string, bold: boolean): void => {
    flushText();
    if (current.paragraphs.length) sections.push(current);
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text, bold });
    // The next section inherits the new path.
    current = { headingPath: path(), paragraphs: [] };
  };

  /** A bold label sits one level below the nearest real heading. */
  const boldLevel = (): number => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      if (!stack[index].bold) return Math.min(6, stack[index].level + 1);
    }
    return 1;
  };

  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    // Fenced code is content: a "# comment" inside it is not a heading.
    if (FENCE.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    if (inFence) {
      buffer.push(line);
      continue;
    }

    const atx = HEADING_PATTERN.exec(line);
    if (atx) {
      openHeading(atx[1].length, atx[2].trim(), false);
      continue;
    }

    // Headings below must stand alone: start of text or after a blank line.
    const standsAlone = index === 0 || !lines[index - 1].trim();
    const trimmed = line.trim();
    const labelLike =
      standsAlone &&
      trimmed.length > 0 &&
      trimmed.length <= MAX_HEADING_CHARS &&
      !TABLE_ROW.test(line);

    // Setext: "Title" underlined with === (level 1) or --- (level 2).
    const next = lines[index + 1];
    const underline = next !== undefined ? SETEXT_UNDERLINE.exec(next) : null;
    if (labelLike && underline && !/^[-*+]\s/.test(trimmed)) {
      openHeading(underline[1].startsWith('=') ? 1 : 2, trimmed, false);
      index += 1;
      continue;
    }

    // A whole-line bold label ("**Deluxe Room**") names what follows it. At the
    // very end there is nothing to name, so it stays content and is kept.
    const bold = labelLike ? BOLD_LINE.exec(line) : null;
    if (bold && lines.slice(index + 1).some((rest) => rest.trim())) {
      openHeading(boldLevel(), bold[2].trim(), true);
      continue;
    }

    buffer.push(line);
  }

  flushText();
  if (current.paragraphs.length) sections.push(current);
  return sections;
}

/**
 * Splits a markdown table between rows, never inside one, and repeats the
 * header row on every continuation piece so a row like "| 370 sq ft |" is
 * never separated from the column names that say what it is.
 */
function splitTable(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const rows = text.split('\n');
  const hasHeader = rows.length > 2 && TABLE_SEPARATOR.test(rows[1]);
  const header = hasHeader ? `${rows[0]}\n${rows[1]}` : '';
  // A header that eats most of the budget would leave room for almost no rows.
  const repeat = hasHeader && header.length <= maxChars / 2 ? header : '';
  const body = hasHeader ? rows.slice(2) : rows;

  const pieces: string[] = [];
  let buffer = hasHeader ? header : '';
  let hasRows = false;

  const flush = (): void => {
    if (hasRows) pieces.push(buffer);
    buffer = repeat;
    hasRows = false;
  };

  for (const row of body) {
    const candidate = buffer ? `${buffer}\n${row}` : row;
    if (candidate.length <= maxChars) {
      buffer = candidate;
      hasRows = true;
      continue;
    }
    if (hasRows) flush();
    const fresh = buffer ? `${buffer}\n${row}` : row;
    if (fresh.length <= maxChars) {
      buffer = fresh;
      hasRows = true;
      continue;
    }
    // One row longer than a whole chunk: last resort, split the row itself.
    if (!hasHeader && buffer) pieces.push(buffer);
    for (const part of hardSplit(row, Math.max(50, maxChars - repeat.length - 1))) {
      pieces.push(repeat ? `${repeat}\n${part}` : part);
    }
    buffer = repeat;
    hasRows = false;
  }
  if (hasRows) pieces.push(buffer);
  else if (!pieces.length && buffer) pieces.push(buffer);
  return pieces;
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

    for (const block of section.paragraphs) {
      const pieces = block.table ? splitTable(block.text, limit) : splitLongText(block.text, limit);
      for (const piece of pieces) {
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
