import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { KnowledgeSource } from '../generated/prisma-kb';
import { FILE_STORAGE, type FileStorage } from '../content/storage/file-storage';
import { EmbeddingsService } from '../llm/embeddings.service';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { AnswerCacheService } from './answer-cache.service';
import { CHUNKER_VERSION, chunkFingerprint, chunkMarkdown } from './chunking';
import { DocumentParseError, extractDocumentText, type KbDocumentType } from './document-parser';
import { KnowledgeRepository } from './knowledge.repository';

/**
 * Writes hotel knowledge into Supabase.
 *
 * A source is identified by (hotelId, externalKey). Re-ingesting identical
 * content is a no-op; changed content becomes a new version, and the older
 * versions are deleted in the same transaction that activates the new one. That
 * gives atomic cut-over: a guest question never sees a half-indexed document,
 * and the old version keeps serving until the new one is complete. Only the
 * live version (plus any newer one still processing) is kept; an old version's
 * uploaded file is deleted from storage once no remaining version uses it.
 *
 * Two ways in, one way through:
 * - `enqueue` / `enqueueDocument` (staff edits, uploads, gap answers) create a
 *   `processing` version and a job; `KnowledgeIngestionWorker` runs it. A big
 *   document never holds a request open, and never queues behind or ahead of
 *   guest replies, which have their own worker.
 * - `ingest` (seeds, evals, the content-catalogue mirror) runs synchronously.
 * Both end in `processSource`.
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

export interface IngestDocumentInput {
  hotelId: string;
  type: KbSourceType;
  externalKey: string;
  title: string;
  bytes: Buffer;
  file: KbDocumentType;
  fileName: string;
  /** Required to put a new file on a key that already exists. */
  replace: boolean;
}

export interface EditDocumentTextInput {
  hotelId: string;
  externalKey: string;
  type: KbSourceType;
  title: string;
  body: string;
  editedBy?: string;
}

export interface IngestSourceResult {
  sourceId: string;
  version: number;
  chunks: number;
  reused: boolean;
  embeddingProvider: string;
}

export interface EnqueueResult {
  sourceId: string;
  version: number;
  /** `reused`: identical content is already live; nothing was queued. */
  status: 'queued' | 'reused';
}

export const MAX_BODY_CHARS = 200_000;
const MAX_CHUNKS = 500;
const EXTERNAL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{1,79}$/;

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly embeddings: EmbeddingsService,
    @Optional() private readonly hotels?: HotelRepository,
    @Optional() private readonly cache?: AnswerCacheService,
    @Optional() @Inject(FILE_STORAGE) private readonly storage?: FileStorage,
  ) {}

  // ── Synchronous path ────────────────────────────────────────────────

  async ingest(input: IngestSourceInput): Promise<IngestSourceResult> {
    const prepared = this.prepareText(input);
    const latest = await this.repo.findLatestSource(input.hotelId, input.externalKey);

    if (latest && this.isCurrent(latest, prepared.contentHash)) {
      return {
        sourceId: latest.id,
        version: latest.version,
        chunks: await this.repo.countSourceChunks(latest.id),
        reused: true,
        embeddingProvider: this.embeddings.provider,
      };
    }

    const source = await this.createVersion(input, latest, {
      ...(input.metadata ?? {}),
      body: prepared.body,
      contentHash: prepared.contentHash,
    });

    try {
      await this.processSource(source.id);
    } catch (error) {
      // Still inactive, so never retrievable; remove it rather than leaving
      // orphan rows behind.
      await this.repo.discardSource(source.id);
      throw error;
    }

    const done = await this.repo.findSource(source.id);
    return {
      sourceId: source.id,
      version: source.version,
      chunks: readMetadataNumber(done?.metadata, 'chunkCount') ?? 0,
      reused: false,
      embeddingProvider: this.embeddings.provider,
    };
  }

  // ── Queued path ─────────────────────────────────────────────────────

  async enqueue(input: IngestSourceInput): Promise<EnqueueResult> {
    const prepared = this.prepareText(input);
    const latest = await this.repo.findLatestSource(input.hotelId, input.externalKey);

    if (latest && this.isCurrent(latest, prepared.contentHash)) {
      return { sourceId: latest.id, version: latest.version, status: 'reused' };
    }
    // A double-click on Save queues the same text twice; answer with the
    // version already on its way.
    if (
      latest?.status === 'processing' &&
      readMetadataString(latest.metadata, 'contentHash') === prepared.contentHash
    ) {
      return { sourceId: latest.id, version: latest.version, status: 'queued' };
    }

    const source = await this.createVersion(input, latest, {
      ...(input.metadata ?? {}),
      body: prepared.body,
      contentHash: prepared.contentHash,
    });
    await this.repo.enqueueJob(source.id, input.hotelId);
    return { sourceId: source.id, version: source.version, status: 'queued' };
  }

  /**
   * Stores the original file and queues it. Text is extracted by the worker,
   * so an upload request returns as soon as the bytes are safe on disk.
   */
  async enqueueDocument(input: IngestDocumentInput): Promise<EnqueueResult> {
    if (!this.storage) throw new Error('File storage is not available.');
    this.validateIdentity(input);

    const contentHash = createHash('sha256')
      .update(input.title.trim())
      .update('\u0000')
      .update(input.bytes)
      .digest('hex');
    const latest = await this.repo.findLatestSource(input.hotelId, input.externalKey);

    // Two different files must never silently share a key.
    if (latest && latest.status !== 'removed' && !input.replace) {
      throw new ConflictException(
        `A source with the key "${input.externalKey}" already exists. Choose another title, or replace that source's file.`,
      );
    }
    if (latest && this.isCurrent(latest, contentHash)) {
      return { sourceId: latest.id, version: latest.version, status: 'reused' };
    }

    const version = (latest?.version ?? 0) + 1;
    const storageKey = `kb/${input.hotelId}/${input.externalKey}/v${version}.${input.file.extension}`;
    await this.storage.put(storageKey, input.bytes, input.file.mimeType);

    const source = await this.createVersion(input, latest, {
      contentHash,
      file: {
        storageKey,
        kind: input.file.kind,
        mimeType: input.file.mimeType,
        extension: input.file.extension,
        fileName: input.fileName.slice(0, 200),
        size: input.bytes.length,
      },
    });
    await this.repo.enqueueJob(source.id, input.hotelId);
    return { sourceId: source.id, version: source.version, status: 'queued' };
  }

  /**
   * Saves staff's corrections to the text read from an uploaded document as a
   * new version. The version keeps the original file, so it can still be
   * downloaded, but is answered from the edited text: `sourceText` prefers
   * `body` to the file. Replacing the file later reads the new file afresh.
   */
  async editDocumentText(input: EditDocumentTextInput): Promise<EnqueueResult> {
    const latest = await this.repo.findLatestSource(input.hotelId, input.externalKey);
    if (!latest || latest.status === 'removed') throw new NotFoundException('Source not found.');
    const metadata = asRecord(latest.metadata);
    const file = asRecord(metadata.file);
    if (typeof file.storageKey !== 'string') {
      throw new BadRequestException('This source is written text. Save it as text instead.');
    }

    const prepared = this.prepareText({ ...input, externalKey: latest.externalKey });
    if (this.isCurrent(latest, prepared.contentHash)) {
      return { sourceId: latest.id, version: latest.version, status: 'reused' };
    }
    if (latest.status === 'processing') {
      // A double-click on Save: answer with the version already on its way.
      if (readMetadataString(metadata, 'contentHash') === prepared.contentHash) {
        return { sourceId: latest.id, version: latest.version, status: 'queued' };
      }
      throw new BadRequestException(
        'This document is still being read. Edit it once it has finished.',
      );
    }
    if (typeof metadata.body !== 'string' || !metadata.body.trim()) {
      throw new BadRequestException(
        'No text was read from this document yet, so there is nothing to edit. Replace the file or retry it.',
      );
    }

    const source = await this.createVersion(input, latest, {
      file,
      body: prepared.body,
      contentHash: prepared.contentHash,
      textEdited: true,
      editedBy: input.editedBy ?? null,
      editedAt: new Date().toISOString(),
    });
    await this.repo.enqueueJob(source.id, input.hotelId);
    return { sourceId: source.id, version: source.version, status: 'queued' };
  }

  /** Puts the newest failed version of a key back in the queue. */
  async retry(hotelId: string, externalKey: string): Promise<EnqueueResult> {
    const latest = await this.repo.findLatestSource(hotelId, externalKey);
    if (!latest) throw new NotFoundException('Source not found.');
    if (latest.status !== 'failed') {
      throw new BadRequestException('Only a source that failed to process can be retried.');
    }
    const metadata = asRecord(latest.metadata);
    const hasBody = typeof metadata.body === 'string' && metadata.body.trim().length > 0;
    const hasFile = typeof asRecord(metadata.file).storageKey === 'string';
    if (!hasBody && !hasFile) {
      throw new BadRequestException(
        'This source has no stored text or file to process again. Add it again instead.',
      );
    }
    await this.repo.requeueSource(latest);
    return { sourceId: latest.id, version: latest.version, status: 'queued' };
  }

  // ── Shared processing ───────────────────────────────────────────────

  /**
   * Extracts (documents), chunks, embeds and promotes one `processing`
   * version. Throws on failure; `DocumentParseError` means retrying is
   * pointless. Returns 'gone' when the version was removed while queued.
   */
  async processSource(sourceId: string): Promise<'active' | 'superseded' | 'gone'> {
    const source = await this.repo.findSource(sourceId);
    if (!source || source.status !== 'processing') return 'gone';

    const metadata = asRecord(source.metadata);
    const body = await this.sourceText(metadata);

    const chunks = chunkMarkdown(body);
    if (!chunks.length) throw new DocumentParseError('The text produced nothing to index.');
    if (chunks.length > MAX_CHUNKS) {
      throw new DocumentParseError(
        `The text produced ${chunks.length} chunks; the limit is ${MAX_CHUNKS}. Split it into smaller sources.`,
      );
    }

    const vectors = await this.embeddings.embedDocuments(chunks.map((chunk) => chunk.content));

    // A previous attempt may have written chunks before failing.
    await this.repo.deleteChunks(source.id);
    await this.repo.insertChunks(
      chunks.map((chunk, index) => ({
        sourceId: source.id,
        hotelId: source.hotelId,
        chunkIndex: chunk.index,
        content: chunk.content,
        embedding: vectors[index],
      })),
    );
    await this.repo.updateSourceMetadata(source.id, {
      ...metadata,
      // Kept so staff can view and edit the source later; chunks alone lose formatting.
      body,
      chunkCount: chunks.length,
      chunkerVersion: CHUNKER_VERSION,
      embeddingProvider: this.embeddings.provider,
      embeddingModel: this.embeddings.model,
    });

    const { outcome, staleFiles } = await this.repo.promoteSource({
      hotelId: source.hotelId,
      externalKey: source.externalKey,
      sourceId: source.id,
    });
    await this.removeFiles(staleFiles);

    if (outcome === 'active') {
      await this.knowledgeChanged(source.hotelId);
      this.logger.log(
        `Ingested ${source.hotelId}/${source.externalKey} v${source.version}: ${chunks.length} chunks (${this.embeddings.provider})`,
      );
    }
    return outcome;
  }

  /**
   * Re-chunks and re-embeds a live version as a new version, after a chunker
   * or embedding-model change. The live version keeps answering until the new
   * one is complete. Documents reuse their extracted text; the file is kept.
   */
  async reindex(
    source: KnowledgeSource,
    options: { force?: boolean } = {},
  ): Promise<'current' | 'busy' | 'reindexed'> {
    const contentHash = readMetadataString(source.metadata, 'contentHash') ?? '';
    if (!options.force && this.isCurrent(source, contentHash)) return 'current';

    const latest = await this.repo.findLatestSource(source.hotelId, source.externalKey);
    if (!latest || latest.id !== source.id) return 'busy';

    const kept = { ...asRecord(source.metadata) };
    for (const key of ['chunkCount', 'chunkerVersion', 'embeddingProvider', 'embeddingModel']) {
      delete kept[key];
    }
    if (typeof kept.body !== 'string' && !asRecord(kept.file).storageKey) {
      // Very old sources kept no text: rebuild it from their chunks.
      kept.body = (await this.repo.chunkTexts(source.id)).join('\n\n');
    }

    const next = await this.createVersion(
      {
        hotelId: source.hotelId,
        type: source.type as KbSourceType,
        externalKey: source.externalKey,
        title: source.title,
      },
      latest,
      kept,
    );
    try {
      await this.processSource(next.id);
    } catch (error) {
      await this.repo.discardSource(next.id);
      throw error;
    }
    return 'reindexed';
  }

  async remove(hotelId: string, externalKey: string): Promise<{ retiredVersions: number }> {
    const retiredVersions = await this.repo.deactivateSource(hotelId, externalKey);
    if (retiredVersions > 0) await this.knowledgeChanged(hotelId);
    return { retiredVersions };
  }

  /**
   * Deletes uploaded files that belonged only to deleted versions.
   * Best-effort: the versions are already gone, and a file left behind costs
   * storage, not correctness.
   */
  private async removeFiles(storageKeys: string[]): Promise<void> {
    if (!this.storage) return;
    for (const key of storageKeys) {
      await this.storage.remove(key).catch((error: Error) => {
        this.logger.warn(`Could not delete old knowledge file ${key}: ${error.message}`);
      });
    }
  }

  /** Streams a source's original file, for download. Null when it has none. */
  async openFile(
    source: KnowledgeSource,
  ): Promise<{ stream: Readable; mimeType: string; fileName: string } | null> {
    const file = asRecord(asRecord(source.metadata).file);
    if (!this.storage || typeof file.storageKey !== 'string') return null;
    const stream = await this.storage.stream(file.storageKey);
    if (!stream) return null;
    return {
      stream,
      mimeType: typeof file.mimeType === 'string' ? file.mimeType : 'application/octet-stream',
      fileName: typeof file.fileName === 'string' ? file.fileName : `${source.externalKey}`,
    };
  }

  /**
   * Anything a guest could now be told differently: bump the hotel's KB
   * version (the cache fingerprint) and drop its cached answers. Best-effort:
   * the knowledge change itself already succeeded.
   */
  async knowledgeChanged(hotelId: string): Promise<void> {
    await this.hotels?.bumpKbVersion(hotelId).catch((error: Error) => {
      this.logger.warn(`KB version bump failed for ${hotelId}: ${error.message}`);
    });
    await this.cache?.purgeHotel(hotelId).catch((error: Error) => {
      this.logger.warn(`Answer cache purge failed for ${hotelId}: ${error.message}`);
    });
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  private async sourceText(metadata: Record<string, unknown>): Promise<string> {
    if (typeof metadata.body === 'string' && metadata.body.trim()) return metadata.body.trim();

    const file = asRecord(metadata.file);
    if (typeof file.storageKey !== 'string' || typeof file.kind !== 'string') {
      throw new DocumentParseError('There is no stored text or file to process.');
    }
    if (!this.storage) throw new Error('File storage is not available.');
    const stream = await this.storage.stream(file.storageKey);
    if (!stream) throw new DocumentParseError('The uploaded file is missing from storage.');

    const text = (
      await extractDocumentText(await readAll(stream), file.kind as KbDocumentType['kind'])
    ).trim();
    if (!text) throw new DocumentParseError('No text could be extracted from this file.');
    if (text.length > MAX_BODY_CHARS) {
      throw new DocumentParseError(
        `This document has ${text.length.toLocaleString('en-IN')} characters of text; the limit is ${MAX_BODY_CHARS.toLocaleString('en-IN')}. Split it into smaller files.`,
      );
    }
    return text;
  }

  /**
   * Same content, same embedding model and same chunker as the live version.
   * A model swap or a chunker change must re-index: vectors from different
   * models are not comparable, and old chunks keep the old chunker's flaws.
   */
  private isCurrent(latest: KnowledgeSource, contentHash: string): boolean {
    return (
      latest.active &&
      latest.status === 'active' &&
      readMetadataString(latest.metadata, 'contentHash') === contentHash &&
      readMetadataString(latest.metadata, 'embeddingModel') === this.embeddings.model &&
      readMetadataNumber(latest.metadata, 'chunkerVersion') === CHUNKER_VERSION
    );
  }

  private validateIdentity(input: {
    hotelId: string;
    externalKey: string;
    title: string;
    type: KbSourceType;
  }): void {
    if (!input.hotelId.trim()) throw new BadRequestException('hotelId is required.');
    if (!EXTERNAL_KEY_PATTERN.test(input.externalKey)) {
      throw new BadRequestException(
        'externalKey must be 2–80 chars of lowercase letters, digits, dot, dash or underscore.',
      );
    }
    if (!input.title.trim()) throw new BadRequestException('title is required.');
    if (!KB_SOURCE_TYPES.includes(input.type)) {
      throw new BadRequestException(`Unsupported source type "${input.type}".`);
    }
  }

  private prepareText(input: IngestSourceInput): { body: string; contentHash: string } {
    this.validateIdentity(input);
    const body = input.body.trim();
    if (!body) throw new BadRequestException('body is required.');
    if (body.length > MAX_BODY_CHARS) {
      throw new BadRequestException(`body exceeds ${MAX_BODY_CHARS} characters.`);
    }
    // Fail fast in the request rather than in the worker.
    if (chunkMarkdown(body).length > MAX_CHUNKS) {
      throw new BadRequestException(
        `body produces more than ${MAX_CHUNKS} chunks. Split the document.`,
      );
    }
    return { body, contentHash: chunkFingerprint(input.title, body) };
  }

  private async createVersion(
    input: { hotelId: string; type: KbSourceType; externalKey: string; title: string },
    latest: KnowledgeSource | null,
    metadata: Record<string, unknown>,
  ): Promise<KnowledgeSource> {
    const version = (latest?.version ?? 0) + 1;
    try {
      return await this.repo.createSource({
        hotelId: input.hotelId,
        type: input.type,
        title: input.title.trim(),
        externalKey: input.externalKey,
        version,
        metadata: metadata as never,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          `A version ${version} of "${input.externalKey}" is already being written. Retry shortly.`,
        );
      }
      throw error;
    }
  }
}

async function readAll(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream)
    parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array));
  return Buffer.concat(parts);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readMetadataString(metadata: unknown, key: string): string | null {
  const value = asRecord(metadata)[key];
  return typeof value === 'string' ? value : null;
}

function readMetadataNumber(metadata: unknown, key: string): number | null {
  const value = asRecord(metadata)[key];
  return typeof value === 'number' ? value : null;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  );
}
