/**
 * Converts mammoth's DOCX HTML into the markdown the chunker understands.
 *
 * Word headings become `#` headings and Word tables become `|` rows, because
 * those are exactly the two structures the chunker uses to keep a room's name
 * attached to its facts. Plain-text extraction (mammoth.extractRawText) throws
 * both away, which is why it is not used.
 *
 * mammoth emits a small, predictable subset of HTML (h1–h6, p, strong, em,
 * ul/ol/li, table/tr/td/th, a, br, img), so a focused converter is enough and
 * keeps the dependency list short. Pure, for the eval.
 */

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    }
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Text of an inline fragment: tags dropped, entities decoded, whitespace collapsed. */
function inlineText(html: string, keepBold: boolean): string {
  let text = html.replace(/<br\s*\/?>/gi, ' ');
  text = keepBold ? text.replace(/<\/?(strong|b)>/gi, '**') : text.replace(/<\/?(strong|b)>/gi, '');
  text = text.replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/\s+/g, ' ')
    .replace(/\*\*\s*\*\*/g, '')
    .trim();
}

function tableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  for (const row of tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = (row.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) ?? []).map((cell) =>
      inlineText(cell, false).replace(/\|/g, '\\|'),
    );
    if (cells.some(Boolean)) rows.push(cells);
  }
  if (!rows.length) return '';

  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, index) => cells[index] ?? '').join(' | ')} |`;

  const [header, ...body] = rows;
  return [line(header), `|${' --- |'.repeat(width)}`, ...body.map(line)].join('\n');
}

export function htmlToMarkdown(html: string): string {
  let text = html.replace(/\r\n?/g, '\n').replace(/<img[^>]*>/gi, '');

  // Tables first: their cells contain <p> tags the block rules would split.
  text = text.replace(/<table[\s\S]*?<\/table>/gi, (table) => `\n\n${tableToMarkdown(table)}\n\n`);

  text = text.replace(
    /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_match, level: string, inner: string) => {
      const heading = inlineText(inner, false);
      return heading ? `\n\n${'#'.repeat(Number(level))} ${heading}\n\n` : '\n\n';
    },
  );

  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_match, inner: string) => {
    const item = inlineText(inner.replace(/<\/?(ul|ol)[^>]*>/gi, ' '), true);
    return item ? `\n- ${item}` : '';
  });
  text = text.replace(/<\/?(ul|ol)[^>]*>/gi, '\n\n');

  text = text.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_match, inner: string) => {
    const paragraph = inlineText(inner, true);
    return paragraph ? `\n\n${paragraph}\n\n` : '\n\n';
  });

  // Anything left over: inline markup outside a paragraph.
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?(strong|b)>/gi, '**');
  text = decodeEntities(text.replace(/<[^>]+>/g, ''));

  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
