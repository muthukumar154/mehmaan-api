import { htmlToMarkdown } from './html-to-markdown';

/**
 * Knowledge-base documents: type sniffing at upload, text extraction in the
 * ingestion worker.
 *
 * The declared content type is never trusted on its own; the bytes decide.
 * Legacy `.doc` (OLE) files are refused with a clear message instead of being
 * handed to a DOCX parser that cannot read them.
 */

export type KbDocumentKind = 'pdf' | 'docx' | 'markdown';

export interface KbDocumentType {
  kind: KbDocumentKind;
  mimeType: string;
  extension: 'pdf' | 'docx' | 'md' | 'txt';
}

/** Content types the upload route accepts as a raw body. */
export const KB_DOCUMENT_UPLOAD_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'application/octet-stream',
] as const;

export const KB_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;

/** Thrown for a document that will never parse; the worker does not retry it. */
export class DocumentParseError extends Error {
  readonly permanent = true;
}

export type KbDocumentCheck = { ok: true; type: KbDocumentType } | { ok: false; error: string };

export function checkKbDocument(
  bytes: Buffer | undefined,
  declaredType?: string,
  fileName?: string,
): KbDocumentCheck {
  if (!bytes?.length) return { ok: false, error: 'The file is empty.' };
  if (bytes.length > KB_DOCUMENT_MAX_BYTES) {
    return { ok: false, error: 'Documents must be 20 MB or smaller.' };
  }

  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { ok: true, type: { kind: 'pdf', mimeType: 'application/pdf', extension: 'pdf' } };
  }

  // DOCX is a zip whose local headers name word/document.xml in plain text.
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    if (bytes.includes('word/document.xml', 0, 'latin1')) {
      return {
        ok: true,
        type: {
          kind: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          extension: 'docx',
        },
      };
    }
    return { ok: false, error: 'This zip file is not a Word document.' };
  }

  if (bytes.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
    return {
      ok: false,
      error: 'Old Word .doc files are not supported. Save it as .docx or PDF and upload again.',
    };
  }

  if (isUtf8Text(bytes)) {
    const markdown =
      declaredType?.startsWith('text/markdown') || /\.(md|markdown)$/i.test(fileName ?? '');
    return {
      ok: true,
      type: {
        kind: 'markdown',
        mimeType: markdown ? 'text/markdown' : 'text/plain',
        extension: markdown ? 'md' : 'txt',
      },
    };
  }

  return { ok: false, error: 'Upload a PDF, Word (.docx), text or Markdown file.' };
}

function isUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Extracts markdown-ish text the chunker can structure. */
export async function extractDocumentText(bytes: Buffer, kind: KbDocumentKind): Promise<string> {
  switch (kind) {
    case 'pdf':
      return extractPdf(bytes);
    case 'docx':
      return extractDocx(bytes);
    case 'markdown':
      return bytes.toString('utf8').replace(/^\uFEFF/, '');
  }
}

async function extractPdf(bytes: Buffer): Promise<string> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(bytes) });
  let raw: string;
  try {
    raw = (await parser.getText()).text ?? '';
  } catch (error) {
    throw new DocumentParseError(`This PDF could not be read: ${(error as Error).message}`);
  } finally {
    await parser.destroy().catch(() => undefined);
  }

  const text = normalisePdfText(raw);
  if (text.replace(/\s+/g, '').length < 20) {
    throw new DocumentParseError(
      'No text found in this PDF. It looks scanned (images of pages); upload a text PDF or a Word file.',
    );
  }
  return text;
}

async function extractDocx(bytes: Buffer): Promise<string> {
  const mammoth = await import('mammoth');
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer: bytes })).value;
  } catch (error) {
    throw new DocumentParseError(`This Word file could not be read: ${(error as Error).message}`);
  }
  const text = htmlToMarkdown(html);
  if (!text.trim()) throw new DocumentParseError('This Word file has no text.');
  return text;
}

const PAGE_MARKER = /^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/i;
const BULLET = /^\s*(?:[•●▪◦‣*-]|\d{1,2}[.)])\s+/;
const ENDS_SENTENCE = /[.!?:;।)]$/;

/**
 * PDF text arrives hard-wrapped at the page width. Lines that continue a
 * sentence are joined so a paragraph is one paragraph again; bullets, blank
 * lines and lines after a full stop keep their breaks. Pure, for the eval.
 */
export function normalisePdfText(raw: string): string {
  const out: string[] = [];
  for (const sourceLine of raw.replace(/\r\n?/g, '\n').split('\n')) {
    if (PAGE_MARKER.test(sourceLine)) continue;
    const line = sourceLine.replace(/\s+$/g, '').replace(/^\s*[•●▪◦‣]\s+/, '- ');

    const previous = out[out.length - 1];
    const continues =
      previous !== undefined &&
      previous.trim() !== '' &&
      line.trim() !== '' &&
      !BULLET.test(line) &&
      !ENDS_SENTENCE.test(previous.trim()) &&
      /^\s*[\p{Ll}\d(]/u.test(line);

    if (continues) {
      out[out.length - 1] = `${previous.trimEnd()} ${line.trim()}`;
    } else {
      out.push(line);
    }
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
