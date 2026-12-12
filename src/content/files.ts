/**
 * Upload checks for catalogue files. The declared content type is only a
 * hint: the bytes must start like the type they claim, so a renamed script
 * cannot be served from our media URL as a "PDF".
 */

export type FileKind = 'image' | 'pdf' | 'video';

export const MAX_BYTES: Record<FileKind, number> = {
  image: 5 * 1024 * 1024,
  pdf: 20 * 1024 * 1024,
  // WhatsApp's limit for a video message.
  video: 16 * 1024 * 1024,
};

/** Content types the upload routes accept (the raw body parser's filter). */
export const UPLOAD_TYPES = ['image/jpeg', 'image/png', 'application/pdf', 'video/mp4'] as const;

export interface CheckedFile {
  kind: FileKind;
  mimeType: (typeof UPLOAD_TYPES)[number];
  extension: 'jpg' | 'png' | 'pdf' | 'mp4';
}

const KIND_NAMES: Record<FileKind, string> = {
  image: 'JPEG or PNG photos',
  pdf: 'PDF files',
  video: 'MP4 videos',
};

export type FileCheck = { ok: true; file: CheckedFile } | { ok: false; error: string };

export function checkUpload(
  bytes: Buffer | undefined,
  declaredType: string | undefined,
  allowed: readonly FileKind[] = ['image', 'pdf'],
): FileCheck {
  if (!bytes?.length) return { ok: false, error: 'The file is empty.' };
  const detected = sniff(bytes);
  if (!detected || !allowed.includes(detected.kind)) {
    const names = allowed.map((kind) => KIND_NAMES[kind]);
    const list =
      names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
    return { ok: false, error: `Only ${list} can be uploaded.` };
  }
  const declared = (declaredType ?? '').split(';')[0].trim().toLowerCase();
  if (declared && declared !== detected.mimeType) {
    return { ok: false, error: 'The file does not match its type.' };
  }
  if (bytes.length > MAX_BYTES[detected.kind]) {
    const mb = MAX_BYTES[detected.kind] / (1024 * 1024);
    return {
      ok: false,
      error: `${{ pdf: 'PDFs', image: 'Photos', video: 'Videos' }[detected.kind]} can be at most ${mb} MB.`,
    };
  }
  return { ok: true, file: detected };
}

function sniff(bytes: Buffer): CheckedFile | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: 'image', mimeType: 'image/jpeg', extension: 'jpg' };
  }
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { kind: 'image', mimeType: 'image/png', extension: 'png' };
  }
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { kind: 'pdf', mimeType: 'application/pdf', extension: 'pdf' };
  }
  // ISO media ("....ftyp<brand>"). QuickTime (.mov, brand "qt  ") is not MP4:
  // WhatsApp only plays MP4/3GPP.
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('latin1');
    if (brand !== 'qt  ') return { kind: 'video', mimeType: 'video/mp4', extension: 'mp4' };
  }
  return null;
}

/**
 * A display name safe for a URL segment and a Content-Disposition header:
 * letters, digits, dot, dash and underscore, with the detected extension.
 */
export function safeFileName(
  original: string | undefined,
  extension: CheckedFile['extension'],
): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(original ?? '');
    } catch {
      return original ?? '';
    }
  })();
  const stem = decoded
    .replace(/\.[^.]*$/, '')
    .normalize('NFKD')
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  return `${stem || 'file'}.${extension}`;
}
