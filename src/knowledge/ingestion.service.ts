import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { EmbeddingsService } from '../llm/embeddings.service';
import { chunkFingerprint, chunkMarkdown } from './chunking';
import { KnowledgeRepository } from './knowledge.repository';

/**
 * Writes hotel knowledge into Supabase.
 *
 * A source is identified by (hotelId, externalKey). Re-ingesting identical
 * content is a no-op; changed content becomes a new version, and the previous
 * version is retired in the same transaction that activates the new one. That
 * gives atomic cut-over: a guest question never sees a half-indexed document,
 * and the old version keeps serving until the new one is complete.
 */

export const KB_SOURCE_TYPES = [
  'profile',
  'rooms',
  'dining',
  'policies',
  'amenities',
  'location',
  'faq',
  'staff_answer',
  'other',
] as const;

export type KbSourceType = (typeof KB_SOURCE_TYPES)[number];

export interface IngestSourceInput {
  hotelId: string;
  type: KbSourceType;
  externalKey: string;
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
}

export interface IngestSourceResult {
  sourceId: string;
  version: number;
  chunks: number;
  reused: boolean;
  embeddingProvider: string;
}

const MAX_BODY_CHARS = 200_000;
const MAX_CHUNKS = 500;
const EXTERNAL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{1,79}$/;

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly embeddings: EmbeddingsService,
  ) {}

  async ingest(input: IngestSourceInput): Promise<IngestSourceResult> {
    const { hotelId, type, externalKey } = input;
    const title = input.title.trim();
    const body = input.body.trim();

    if (!hotelId.trim()) throw new BadRequestException('hotelId is required.');
    if (!EXTERNAL_KEY_PATTERN.test(externalKey)) {
      throw new BadRequestException(
        'externalKey must be 2–80 chars of lowercase letters, digits, dot, dash or underscore.',
      );
    }
    if (!title) throw new BadRequestException('title is required.');
    if (!body) throw new BadRequestException('body is required.');
    if (body.length > MAX_BODY_CHARS) {
      throw new BadRequestException(`body exceeds ${MAX_BODY_CHARS} characters.`);
    }
    if (!KB_SOURCE_TYPES.includes(type)) {
      throw new BadRequestException(`Unsupported source type "${type}".`);
    }

    const contentHash = chunkFingerprint(title, body);
    const latest = await this.repo.findLatestSource(hotelId, externalKey);
    const embeddingModel = this.embeddings.model;

    // Re-ingest when the text changes *or* the embedding model changes: vectors
    // from different models are not comparable, so a model swap must re-index.
    if (
      latest?.active &&
      readMetadataString(latest.metadata, 'contentHash') === contentHash &&
      readMetadataString(latest.metadata, 'embeddingModel') === embeddingModel
    ) {
      return {
        sourceId: latest.id,
        version: latest.version,
        chunks: await this.repo.countSourceChunks(latest.id),
        reused: true,
        embeddingProvider: this.embeddings.provider,
      };
    }

    const chunks = chunkMarkdown(body);
    if (!chunks.length) throw new BadRequestException('body produced no indexable chunks.');
    if (chunks.length > MAX_CHUNKS) {
      throw new BadRequestException(
        `body produced ${chunks.length} chunks; the limit is ${MAX_CHUNKS}. Split the document.`,
      );
    }

    const vectors = await this.embeddings.embedDocuments(chunks.map((chunk) => chunk.content));
    const version = (latest?.version ?? 0) + 1;

    let source;
    try {
      source = await this.repo.createSource({
        hotelId,
        type,
        title,
        externalKey,
        version,
        metadata: {
          ...(input.metadata ?? {}),
          // Kept so staff can edit the source later; chunks alone lose formatting.
          body,
          contentHash,
          chunkCount: chunks.length,
          embeddingProvider: this.embeddings.provider,
          embeddingModel: this.embeddings.model,
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          `A version ${version} of "${externalKey}" is already being written. Retry shortly.`,
        );
      }
      throw error;
    }

    try {
      await this.repo.insertChunks(
        chunks.map((chunk, index) => ({
          sourceId: source.id,
          hotelId,
          chunkIndex: chunk.index,
          content: chunk.content,
          embedding: vectors[index],
        })),
      );
      await this.repo.promoteSource({ hotelId, externalKey, sourceId: source.id });
    } catch (error) {
      // The source is still inactive at this point, so it cannot be retrieved;
      // remove it rather than leaving orphan chunks behind.
      await this.repo.discardSource(source.id);
      throw error;
    }

    this.logger.log(
      `Ingested ${hotelId}/${externalKey} v${version}: ${chunks.length} chunks (${this.embeddings.provider})`,
    );

    return {
      sourceId: source.id,
      version,
      chunks: chunks.length,
      reused: false,
      embeddingProvider: this.embeddings.provider,
    };
  }

  async remove(hotelId: string, externalKey: string): Promise<{ retiredVersions: number }> {
    const retiredVersions = await this.repo.deactivateSource(hotelId, externalKey);
    return { retiredVersions };
  }
}

function readMetadataString(metadata: unknown, key: string): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  );
}
