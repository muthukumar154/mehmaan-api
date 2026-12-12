import { crc32 } from 'node:zlib';
import { chunkMarkdown } from '../../../src/knowledge/chunking';
import {
  checkKbDocument,
  DocumentParseError,
  extractDocumentText,
  normalisePdfText,
} from '../../../src/knowledge/document-parser';
import { decodeEntities, htmlToMarkdown } from '../../../src/knowledge/html-to-markdown';
import { documentKey } from '../../../src/knowledge/knowledge.controller';
import { assert, assertEqual } from '../assert';

/**
 * Document upload: type sniffing, PDF and DOCX extraction, and that a Word
 * document's headings and tables survive into the chunker. The DOCX and PDF
 * are built here byte by byte, so the real parsers run on real files without
 * fixtures on disk.
 */

// ── Fixture builders ──────────────────────────────────────────────────

/** A zip with stored (uncompressed) entries: all a .docx needs to be valid. */
function storedZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function para(text: string, style?: string, bold = false): string {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  const rPr = bold ? '<w:rPr><w:b/></w:rPr>' : '';
  return `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

function table(rows: string[][]): string {
  const cells = (row: string[]) =>
    `<w:tr>${row.map((cell) => `<w:tc>${para(cell)}</w:tc>`).join('')}</w:tr>`;
  return `<w:tbl>${rows.map(cells).join('')}</w:tbl>`;
}

function docx(body: string): Buffer {
  const style = (id: string, name: string) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/></w:style>`;
  return storedZip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels':
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}>${style('Heading1', 'heading 1')}${style('Heading2', 'heading 2')}</w:styles>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
  });
}

/** A one-page PDF with the given lines in Helvetica, with a correct xref table. */
function pdf(lines: string[]): Buffer {
  const escape = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = [
    'BT',
    '/F1 11 Tf',
    '14 TL',
    '72 760 Td',
    ...lines.map((line) => `(${escape(line)}) Tj T*`),
    'ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

async function expectParseError(promise: Promise<unknown>, pattern: RegExp, label: string) {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof DocumentParseError, `${label}: DocumentParseError`);
    assert(pattern.test((error as Error).message), `${label}: message ${(error as Error).message}`);
    return;
  }
  throw new Error(`${label}: expected a parse error`);
}

export const kbDocumentsCase = {
  name: 'kb-documents',
  async run(): Promise<void> {
    // ── Type sniffing ──────────────────────────────────────────────────
    const sample = docx(para('Hello'));
    const pdfSample = pdf(['Hello']);

    const asPdf = checkKbDocument(pdfSample, 'application/octet-stream', 'x.bin');
    assert(asPdf.ok && asPdf.type.kind === 'pdf', 'PDF sniffed by magic bytes, not name');
    const asDocx = checkKbDocument(sample, 'application/octet-stream');
    assert(asDocx.ok && asDocx.type.kind === 'docx', 'DOCX sniffed as zip with word/document.xml');
    const plainZip = checkKbDocument(storedZip({ 'a.txt': 'x' }));
    assert(!plainZip.ok && /not a Word/.test(plainZip.error), 'other zips refused');
    const oldDoc = checkKbDocument(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    assert(
      !oldDoc.ok && /\.doc files are not supported/.test(oldDoc.error),
      '.doc refused clearly',
    );
    const md = checkKbDocument(Buffer.from('# Pool\nOpen 7–10'), 'text/markdown');
    assert(md.ok && md.type.kind === 'markdown' && md.type.extension === 'md', 'markdown accepted');
    const txt = checkKbDocument(Buffer.from('Pool open 7 to 10'), 'text/plain', 'notes.txt');
    assert(txt.ok && txt.type.extension === 'txt', 'plain text accepted as txt');
    const binary = checkKbDocument(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), 'image/png');
    assert(!binary.ok, 'binary refused');
    assert(!checkKbDocument(Buffer.alloc(0)).ok, 'empty refused');

    // ── HTML → markdown (the DOCX bridge) ──────────────────────────────
    assertEqual(
      decodeEntities('Tom &amp; Jerry &#8377;5 &lt;b&gt;'),
      'Tom & Jerry ₹5 <b>',
      'entities',
    );
    const converted = htmlToMarkdown(
      '<h1>Rooms</h1><p><strong>Deluxe</strong></p><p>King bed &amp; view</p><ul><li>Wi-Fi</li><li>Tea</li></ul>' +
        '<table><tr><td><p>Room</p></td><td><p>Price</p></td></tr><tr><td><p>Deluxe</p></td><td><p>Rs 6,400</p></td></tr></table>',
    );
    assert(converted.includes('# Rooms'), 'h1 → #');
    assert(converted.includes('**Deluxe**'), 'bold-only paragraph kept bold');
    assert(converted.includes('- Wi-Fi\n- Tea'), 'list items');
    assert(
      converted.includes('| Room | Price |\n| --- | --- |\n| Deluxe | Rs 6,400 |'),
      'table rows',
    );

    // ── PDF line rejoining ─────────────────────────────────────────────
    const normalised = normalisePdfText(
      'Check-in is from 2 pm and\ncheck-out is by 11 am.\n\n• Free parking\n• Pool\n\n-- 1 of 2 --\n\nNext page',
    );
    assert(
      normalised.includes('Check-in is from 2 pm and check-out is by 11 am.'),
      'wrapped line joined',
    );
    assert(normalised.includes('- Free parking\n- Pool'), 'bullets become list items');
    assert(!normalised.includes('1 of 2'), 'page markers dropped');

    // ── Real DOCX through mammoth ──────────────────────────────────────
    const roomsDocx = docx(
      para('Rooms', 'Heading1') +
        para('Deluxe Room', 'Heading2') +
        para('A king bed and a garden view.') +
        table([
          ['Room', 'Size', 'Price'],
          ['Deluxe', '370 sq ft', 'Rs 6,400'],
          ['Suite', '520 sq ft', 'Rs 9,800'],
        ]) +
        para('Policies', 'Heading1') +
        para('Pets are not allowed.'),
    );
    const docxText = await extractDocumentText(roomsDocx, 'docx');
    assert(docxText.includes('# Rooms'), `DOCX heading 1 kept: ${docxText}`);
    assert(docxText.includes('## Deluxe Room'), 'DOCX heading 2 kept');
    assert(docxText.includes('| Deluxe | 370 sq ft | Rs 6,400 |'), 'DOCX table row kept');
    const docxChunks = chunkMarkdown(docxText);
    const suiteChunk = docxChunks.find((chunk) => chunk.content.includes('Rs 9,800'));
    assert(suiteChunk, 'suite row chunked');
    assert(
      suiteChunk.content.includes('Rooms > Deluxe Room'),
      'row chunk carries its heading path',
    );
    assert(
      suiteChunk.content.includes('| Room | Size | Price |'),
      'row chunk carries the table header',
    );
    const petsChunk = docxChunks.find((chunk) => chunk.content.includes('Pets are not allowed'));
    assert(petsChunk?.content.includes('Policies'), 'later section gets its own heading');
    assert(!petsChunk?.content.includes('Deluxe Room'), 'no carry-over from the previous section');

    // ── Real PDF through pdf-parse ─────────────────────────────────────
    const pdfText = await extractDocumentText(
      pdf([
        'Airport transfers',
        'The hotel pickup costs INR 1,200 per car and must be',
        'booked 4 hours before arrival.',
      ]),
      'pdf',
    );
    assert(
      /INR 1,200 per car and must be booked 4 hours/.test(pdfText),
      `PDF text joined: ${pdfText}`,
    );

    await expectParseError(
      extractDocumentText(pdf(['']), 'pdf'),
      /scanned|no text|OCR/i,
      'PDF with no text layer',
    );
    await expectParseError(
      extractDocumentText(Buffer.from('%PDF-1.4 broken'), 'pdf'),
      /.+/,
      'corrupt PDF',
    );

    // ── Upload keys ────────────────────────────────────────────────────
    assertEqual(documentKey('Room Rates 2026!'), 'doc-room-rates-2026', 'document key from title');
    assert(/^doc-[a-z0-9]+$/.test(documentKey('मेन्यू')), 'non-latin title still gets a valid key');
    assert(documentKey('x'.repeat(200)).length <= 80, 'key within 80 chars');
  },
};
