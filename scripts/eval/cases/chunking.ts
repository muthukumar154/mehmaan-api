import {
  CHUNKER_VERSION,
  chunkFingerprint,
  chunkMarkdown,
  formatHeadingPath,
  MAX_HEADING_PATH_CHARS,
  type Chunk,
} from '../../../src/knowledge/chunking';
import { assert, assertEqual } from '../assert';

function joined(chunks: Chunk[]): string {
  return chunks.map((chunk) => chunk.content.replace(/\s+/g, ' ').trim()).join(' ');
}

const SAMPLE = `# Policies

Check-in is from 2:00 pm. Check-out is by 11:00 am.

## Cancellation

Free cancellation until 72 hours before arrival. Later cancellations are charged one night.

## Pets

Pets are not allowed, except registered assistance dogs.

# Dining

Neem serves breakfast from 7:00 am to 10:30 am.
`;

export const chunkingCase = {
  name: 'chunking',
  run(): void {
    const chunks = chunkMarkdown(SAMPLE);

    assert(chunks.length >= 2, 'sample produces multiple chunks');
    assertEqual(
      chunks.map((chunk) => chunk.index).join(','),
      chunks.map((_, index) => index).join(','),
      'indexes are sequential',
    );

    // Every chunk carries its heading path so a fragment is self-describing.
    const cancellation = chunks.find((chunk) => chunk.content.includes('Free cancellation'));
    assert(cancellation, 'cancellation chunk exists');
    assertEqual(cancellation.headingPath, 'Policies > Cancellation', 'heading path');
    assert(cancellation.content.startsWith('Policies > Cancellation\n'), 'heading prefix');

    const dining = chunks.find((chunk) => chunk.content.includes('Neem serves'));
    assert(dining, 'dining chunk exists');
    assertEqual(dining.headingPath, 'Dining', 'second top-level heading');

    // Nothing is dropped.
    const text = joined(chunks);
    for (const expected of [
      'Check-in is from 2:00 pm',
      'Free cancellation until 72 hours',
      'Pets are not allowed',
      'Neem serves breakfast',
    ]) {
      assert(text.includes(expected), `content preserved: ${expected}`);
    }

    // No chunk exceeds the budget, including its heading prefix.
    for (const chunk of chunks) {
      assert(chunk.content.length <= 1_200, `chunk ${chunk.index} within budget`);
    }

    // A long paragraph is split on sentence boundaries and keeps every sentence.
    const longParagraph = Array.from(
      { length: 40 },
      (_, index) => `Sentence number ${index + 1} talks about room service at length.`,
    ).join(' ');
    const split = chunkMarkdown(`# Long\n\n${longParagraph}`);
    assert(split.length > 1, 'long paragraph splits');
    assertEqual(
      split.filter((chunk) => chunk.content.includes('Sentence number 40')).length,
      1,
      'last sentence kept once',
    );
    for (let index = 1; index <= 40; index += 1) {
      assert(joined(split).includes(`Sentence number ${index}`), `sentence ${index} preserved`);
    }

    // Tiny heading-only sections do not produce chunks.
    assertEqual(
      chunkMarkdown('# Title\n\n## Empty\n\n## Next\n\nText here.').length,
      1,
      'empty headings skipped',
    );
    assertEqual(chunkMarkdown('   \n\n  ').length, 0, 'blank body yields nothing');

    // Windows line endings and tabs are normalised.
    const crlf = chunkMarkdown('# A\r\n\r\nLine one\r\nLine two\r\n');
    assertEqual(crlf.length, 1, 'crlf body');
    assert(crlf[0].content.includes('Line one\nLine two'), 'crlf normalised');

    // Fingerprints are stable and change with content.
    const fingerprint = chunkFingerprint('Title', 'Body');
    assertEqual(fingerprint, chunkFingerprint('Title', 'Body'), 'fingerprint stable');
    assert(
      fingerprint !== chunkFingerprint('Title', 'Different body'),
      'fingerprint changes with content',
    );
    assert(fingerprint !== chunkFingerprint('Title2', 'Body'), 'fingerprint changes with title');

    // Unicode and Devanagari survive.
    const hindi = chunkMarkdown('# नियम\n\nचेक-इन दोपहर 2 बजे से है।');
    assert(hindi[0].content.includes('चेक-इन'), 'devanagari preserved');

    // ── v2: tables split between rows, header repeated ──────────────────
    const rows = Array.from(
      { length: 40 },
      (_, index) => `| Room ${index} | ${200 + index * 5} sq ft | Rs ${3000 + index * 100} |`,
    );
    const table = chunkMarkdown(
      `## Rooms\n\n| Room | Size | Price |\n|---|---|---|\n${rows.join('\n')}`,
    );
    assert(table.length > 1, 'long table splits');
    for (const chunk of table) {
      assert(
        chunk.content.includes('| Room | Size | Price |'),
        `table chunk ${chunk.index} has header`,
      );
      const body = chunk.content
        .split('\n')
        .filter((line) => /^\| Room \d/.test(line) || /^\| \d/.test(line));
      for (const line of body) {
        assert(/^\| Room \d+ \| \d+ sq ft \| Rs \d+ \|$/.test(line), `row whole: ${line}`);
      }
      assert(chunk.content.length <= 1_200, `table chunk ${chunk.index} within budget`);
    }
    for (const row of rows) {
      assertEqual(
        table.filter((chunk) => chunk.content.includes(row)).length,
        1,
        `row kept once: ${row}`,
      );
    }

    // Text around a table stays in its own blocks.
    const mixed = chunkMarkdown(
      '# Spa\n\nTreatments:\n| Name | Price |\n|---|---|\n| Massage | Rs 2000 |',
    );
    assert(mixed[0].content.includes('Treatments:\n\n| Name'), 'text and table separated');

    // ── v2: setext and bold-line headings ───────────────────────────────
    const setext = chunkMarkdown('Standard Room\n=============\n\nA cosy room, 290 sq ft.');
    assertEqual(setext[0].headingPath, 'Standard Room', 'setext heading');
    assert(!setext[0].content.includes('==='), 'setext underline consumed');

    const bold = chunkMarkdown(
      '## Rooms\n\n**Standard Room**\nA cosy room, 290 sq ft.\n\n**Deluxe Room**\nLarger, 410 sq ft.',
    );
    const deluxe = bold.find((chunk) => chunk.content.includes('410 sq ft'));
    assertEqual(deluxe?.headingPath, 'Rooms > Deluxe Room', 'bold siblings replace each other');
    const standard = bold.find((chunk) => chunk.content.includes('290 sq ft'));
    assert(!standard?.content.includes('410'), 'bold sections split');

    // Bold inside a sentence, or a short plain label, is not a heading.
    const inline = chunkMarkdown(
      '# Pool\n\nThe pool is **heated** in winter.\n\nOpen daily\nfrom 7 am.',
    );
    assertEqual(inline.length, 1, 'inline bold and plain labels are content');
    assertEqual(inline[0].headingPath, 'Pool', 'path unchanged by labels');

    // ── v2: fenced code is never a heading ──────────────────────────────
    const fenced = chunkMarkdown(
      '# Wifi\n\n```\n# network: GuestNet\n```\n\nPassword at reception.',
    );
    assertEqual(fenced.length, 1, 'fence does not open a section');
    assertEqual(fenced[0].headingPath, 'Wifi', 'fence keeps path');

    // ── v2: long heading paths are capped ───────────────────────────────
    const deep = chunkMarkdown(
      `# Grand Palace Heritage Resort and Spa Udaipur\n## Accommodation and Room Categories Overview\n### Premium Lake View Suites with Private Balcony\n#### Presidential Suite\n\n${'Fine linen and butler service. '.repeat(60)}`,
    );
    for (const chunk of deep) {
      assert((chunk.headingPath ?? '').length <= MAX_HEADING_PATH_CHARS, 'path capped');
      assert(chunk.headingPath?.endsWith('Presidential Suite'), 'path keeps the last heading');
      assert(chunk.content.length <= 1_200, 'deep chunk within budget');
    }
    assertEqual(formatHeadingPath(['A', 'B']), 'A > B', 'short path unchanged');
    assertEqual(CHUNKER_VERSION, 2, 'chunker version bumped with v2 rules');
  },
};
