import { z } from 'zod';
import { KB_SOURCE_TYPES } from './ingestion.service';

export const searchQuerySchema = z.object({
  q: z.string().trim().min(2, 'Ask at least two characters.').max(300),
  limit: z.coerce.number().int().min(1).max(25).default(8),
});

export type SearchQuery = z.infer<typeof searchQuerySchema>;

export const ingestSourceSchema = z.object({
  type: z.enum(KB_SOURCE_TYPES),
  externalKey: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9][a-z0-9._-]{1,79}$/,
      'Use lowercase letters, digits, dot, dash or underscore.',
    ),
  title: z.string().trim().min(3).max(200),
  body: z.string().trim().min(20).max(200_000),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type IngestSourceBody = z.infer<typeof ingestSourceSchema>;

/** Staff's corrections to the text read from an uploaded document. */
export const documentTextSchema = ingestSourceSchema.pick({ type: true, title: true, body: true });

export type DocumentTextBody = z.infer<typeof documentTextSchema>;

const booleanFlag = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => value === true || value === 'true' || value === '1');

/** Query string of a document upload; the file itself is the raw body. */
export const documentUploadSchema = z.object({
  title: z.string().trim().min(3).max(200),
  type: z.enum(KB_SOURCE_TYPES).default('other'),
  key: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9._-]{1,79}$/, 'Use lowercase letters, digits, dot, dash or underscore.')
    .optional(),
  fileName: z.string().trim().max(200).optional(),
  replace: booleanFlag,
});

export type DocumentUpload = z.infer<typeof documentUploadSchema>;

/** Dates are YYYY-MM-DD (a whole day in the hotel's timezone) or ISO timestamps. */
const noticeDate = z.string().trim().max(40).nullish();

export const noticeSchema = z.object({
  title: z.string().trim().min(3).max(120),
  body: z.string().trim().min(3).max(1_000),
  effectiveFrom: noticeDate,
  effectiveTo: noticeDate,
});

export type NoticeBody = z.infer<typeof noticeSchema>;

export const noticeUpdateSchema = noticeSchema.partial();

export type NoticeUpdate = z.infer<typeof noticeUpdateSchema>;
