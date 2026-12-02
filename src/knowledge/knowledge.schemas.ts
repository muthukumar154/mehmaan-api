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
