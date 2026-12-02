import { chunkFingerprint, chunkMarkdown, type Chunk } from '../../../src/knowledge/chunking';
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
  },
};
