import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Hotel } from '../generated/prisma-mongo';
import type { KnowledgeOverride, KnowledgeSource } from '../generated/prisma-kb';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ZodPipe } from '../common/zod.pipe';
import {
  AuditLogRepository,
  KnowledgeGapRepository,
} from '../prisma/mongo/repositories/ops.repository';
import { checkKbDocument } from './document-parser';
import { IngestionService } from './ingestion.service';
import {
  documentTextSchema,
  documentUploadSchema,
  ingestSourceSchema,
  noticeSchema,
  noticeUpdateSchema,
  searchQuerySchema,
  type DocumentTextBody,
  type DocumentUpload,
  type IngestSourceBody,
  type NoticeBody,
  type NoticeUpdate,
  type SearchQuery,
} from './knowledge.schemas';
import { KnowledgeRepository } from './knowledge.repository';
import { noticeState, parseNoticeDate } from './notice-dates';
import { RetrievalService } from './retrieval.service';

/** Notices are injected into every prompt; more than this crowds out the knowledge base. */
export const MAX_OPEN_NOTICES = 3;

@Controller('api/hotels/:slug/kb')
export class KnowledgeController {
  private readonly logger = new Logger(KnowledgeController.name);

  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly ingestion: IngestionService,
    private readonly retrieval: RetrievalService,
    private readonly gaps: KnowledgeGapRepository,
    private readonly audit: AuditLogRepository,
  ) {}

  /** Hybrid retrieval: what the reply agent will see for a guest question. */
  @Get('search')
  @RequirePermission('kb:read')
  @HotelScoped()
  async search(
    @CurrentHotel() hotel: Hotel,
    @Query(new ZodPipe(searchQuerySchema, 'query')) query: SearchQuery,
  ) {
    const result = await this.retrieval.search(hotel.id, query.q, { limit: query.limit });

    return {
      query: query.q,
      provider: result.embeddingProvider,
      degraded: result.degraded,
      timings: result.timings,
      fingerprint: result.fingerprint,
      overrides: result.overrides,
      chunks: result.chunks.map((chunk) => ({
        id: chunk.id,
        content: chunk.content,
        sourceTitle: chunk.sourceTitle,
        sourceType: chunk.sourceType,
        score: Number(chunk.score.toFixed(6)),
        ranks: chunk.ranks,
      })),
    };
  }

  // ── Sources ─────────────────────────────────────────────────────────

  /**
   * One row per key: its newest version, whatever its status, so staff see a
   * document that is still processing or that failed. `liveVersion` says which
   * version guests are being answered from meanwhile.
   */
  @Get('sources')
  @RequirePermission('kb:read')
  @HotelScoped()
  async listSources(@CurrentHotel() hotel: Hotel) {
    const sources = await this.repo.listSources(hotel.id);
    const newest = new Map<string, KnowledgeSource>();
    const live = new Map<string, number>();

    for (const source of sources) {
      // Catalogue items are mirrored here for the agents; they are edited in Content.
      if (isCatalogueKey(source.externalKey)) continue;
      if (!newest.has(source.externalKey)) newest.set(source.externalKey, source);
      if (source.active && !live.has(source.externalKey)) {
        live.set(source.externalKey, source.version);
      }
    }

    return {
      sources: [...newest.values()]
        .filter((source) => source.status !== 'removed')
        .map((source) => ({
          ...sourceSummary(source),
          liveVersion: live.get(source.externalKey) ?? null,
        })),
      totalVersions: sources.length,
    };
  }

  /** One source with its text, for the editor. */
  @Get('sources/:externalKey')
  @RequirePermission('kb:read')
  @HotelScoped()
  async getSource(@CurrentHotel() hotel: Hotel, @Param('externalKey') externalKey: string) {
    const source = await this.repo.latestSource(hotel.id, externalKey);
    if (!source || source.status === 'removed') throw new NotFoundException('Source not found.');

    const metadata = asRecord(source.metadata);
    const stored = typeof metadata.body === 'string' ? metadata.body : null;
    // A document still processing has no text yet; that is not an error.
    const body =
      stored ?? (metadata.file ? '' : (await this.repo.chunkTexts(source.id)).join('\n\n'));

    return {
      source: {
        ...sourceSummary(source),
        body,
        // 'chunks' means the text was rebuilt and may differ slightly in spacing.
        bodySource: stored ? 'stored' : metadata.file ? 'pending' : 'chunks',
      },
    };
  }

  /** Queues a text source; the worker chunks and embeds it. */
  @Post('sources')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async ingest(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(ingestSourceSchema, 'body')) body: IngestSourceBody,
  ) {
    if (isCatalogueKey(body.externalKey)) throw catalogueOwned();
    const existing = await this.repo.latestSource(hotel.id, body.externalKey);
    if (existing && isDocument(existing) && existing.status !== 'removed') {
      throw new BadRequestException(
        'This source is an uploaded document. Replace its file instead of editing the text.',
      );
    }
    const result = await this.ingestion.enqueue({
      hotelId: hotel.id,
      type: body.type,
      externalKey: body.externalKey,
      title: body.title,
      body: body.body,
      metadata: { ...(body.metadata ?? {}), editedBy: actor.userId },
    });
    if (result.status === 'queued') {
      await this.record(hotel, actor, 'kb.source.save', body.externalKey, {
        version: result.version,
      });
    }
    return result;
  }

  /**
   * Upload a document. The raw request body is the file (content type
   * application/pdf, the DOCX type, text/plain or text/markdown); title, type,
   * key and replace come in the query string. A key that already exists needs
   * replace=true, so two different files never overwrite each other by name.
   */
  @Post('documents')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async uploadDocument(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Req() request: Request,
    @Query(new ZodPipe(documentUploadSchema, 'query')) query: DocumentUpload,
  ) {
    const bytes = Buffer.isBuffer(request.body) ? request.body : undefined;
    const check = checkKbDocument(bytes, request.headers['content-type'], query.fileName);
    if (!check.ok) throw new BadRequestException(check.error);

    const externalKey = query.key ?? documentKey(query.title);
    if (isCatalogueKey(externalKey)) throw catalogueOwned();

    const result = await this.ingestion.enqueueDocument({
      hotelId: hotel.id,
      type: query.type,
      externalKey,
      title: query.title,
      bytes: bytes as Buffer,
      file: check.type,
      fileName: query.fileName || `${externalKey}.${check.type.extension}`,
      replace: query.replace,
    });
    if (result.status === 'queued') {
      await this.record(hotel, actor, 'kb.document.upload', externalKey, {
        version: result.version,
        kind: check.type.kind,
        size: (bytes as Buffer).length,
      });
    }
    return { ...result, externalKey };
  }

  /**
   * Saves edited text for an uploaded document as a new version. The file is
   * kept for download; the assistant answers from the edited text.
   */
  @Put('sources/:externalKey/text')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async editDocumentText(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('externalKey') externalKey: string,
    @Body(new ZodPipe(documentTextSchema, 'body')) body: DocumentTextBody,
  ) {
    if (isCatalogueKey(externalKey)) throw catalogueOwned();
    const result = await this.ingestion.editDocumentText({
      hotelId: hotel.id,
      externalKey,
      type: body.type,
      title: body.title,
      body: body.body,
      editedBy: actor.userId,
    });
    if (result.status === 'queued') {
      await this.record(hotel, actor, 'kb.document.edit', externalKey, {
        version: result.version,
      });
    }
    return result;
  }

  /** Streams the original uploaded file. */
  @Get('sources/:externalKey/file')
  @RequirePermission('kb:read')
  @HotelScoped()
  async downloadFile(
    @CurrentHotel() hotel: Hotel,
    @Param('externalKey') externalKey: string,
    @Res() response: Response,
  ): Promise<void> {
    const source = await this.repo.latestSource(hotel.id, externalKey);
    const file =
      source && source.status !== 'removed' ? await this.ingestion.openFile(source) : null;
    if (!file) throw new NotFoundException('This source has no uploaded file.');

    response.setHeader('Content-Type', file.mimeType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
    );
    response.setHeader('Cache-Control', 'private, no-store');
    file.stream.on('error', () => response.destroy());
    file.stream.pipe(response);
  }

  /** Re-queues the newest version of a key after it failed. */
  @Post('sources/:externalKey/retry')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async retry(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('externalKey') externalKey: string,
  ) {
    if (isCatalogueKey(externalKey)) throw catalogueOwned();
    const result = await this.ingestion.retry(hotel.id, externalKey);
    await this.record(hotel, actor, 'kb.source.retry', externalKey, { version: result.version });
    return result;
  }

  @Delete('sources/:externalKey')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async remove(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('externalKey') externalKey: string,
  ) {
    if (isCatalogueKey(externalKey)) throw catalogueOwned();
    const latest = await this.repo.latestSource(hotel.id, externalKey);
    const result = await this.ingestion.remove(hotel.id, externalKey);
    if (result.retiredVersions === 0) return { ...result, reopenedGap: null };

    // A staff answer deleted here goes back to the Questions list, with its
    // text kept as a draft, so the question is not silently forgotten.
    const gapId = readString(latest?.metadata, 'gapId');
    let reopenedGap: string | null = null;
    if (gapId) {
      const gap = await this.gaps.findById(gapId).catch(() => null);
      if (gap && gap.hotelId === hotel.id && gap.status === 'answered') {
        await this.gaps.reopen(gap.id);
        reopenedGap = gap.id;
      }
    }
    await this.record(hotel, actor, 'kb.source.delete', externalKey, { reopenedGap });
    return { ...result, reopenedGap };
  }

  // ── Notices (time-limited overrides) ────────────────────────────────

  @Get('notices')
  @RequirePermission('kb:read')
  @HotelScoped()
  async listNotices(@CurrentHotel() hotel: Hotel) {
    const notices = await this.repo.listOverrides(hotel.id);
    return { notices: notices.map(noticeView), limit: MAX_OPEN_NOTICES };
  }

  @Post('notices')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async createNotice(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(noticeSchema, 'body')) body: NoticeBody,
  ) {
    const window = noticeWindow(body, hotel.timezone);
    if (window.effectiveTo && window.effectiveTo.getTime() <= Date.now()) {
      throw new BadRequestException('The end date is already in the past.');
    }
    await this.assertNoticeRoom(hotel.id);

    const notice = await this.repo.createOverride({
      hotelId: hotel.id,
      title: body.title,
      body: body.body,
      ...window,
    });
    await this.ingestion.knowledgeChanged(hotel.id);
    await this.record(hotel, actor, 'kb.notice.create', notice.id, { title: notice.title });
    return { notice: noticeView(notice) };
  }

  @Patch('notices/:id')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async updateNotice(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodPipe(noticeUpdateSchema, 'body')) body: NoticeUpdate,
  ) {
    const existing = await this.findNotice(hotel, id);
    const window = noticeWindow(
      {
        effectiveFrom:
          body.effectiveFrom !== undefined
            ? body.effectiveFrom
            : existing.effectiveFrom?.toISOString(),
        effectiveTo:
          body.effectiveTo !== undefined ? body.effectiveTo : existing.effectiveTo?.toISOString(),
      },
      hotel.timezone,
    );
    const reopens =
      noticeState(existing) === 'ended' &&
      (!window.effectiveTo || window.effectiveTo.getTime() > Date.now());
    if (reopens || !existing.active) await this.assertNoticeRoom(hotel.id, existing.id);

    const notice = await this.repo.updateOverride(existing.id, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.body !== undefined ? { body: body.body } : {}),
      ...window,
      active: true,
    });
    await this.ingestion.knowledgeChanged(hotel.id);
    await this.record(hotel, actor, 'kb.notice.update', notice.id, { title: notice.title });
    return { notice: noticeView(notice) };
  }

  /** Ends a notice now; it stays in the list as ended. */
  @Post('notices/:id/end')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async endNotice(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    const existing = await this.findNotice(hotel, id);
    const now = new Date();
    const notice = await this.repo.updateOverride(existing.id, {
      effectiveTo: now,
      // A notice that had not started yet would otherwise end before it began.
      ...(existing.effectiveFrom && existing.effectiveFrom > now ? { effectiveFrom: now } : {}),
    });
    await this.ingestion.knowledgeChanged(hotel.id);
    await this.record(hotel, actor, 'kb.notice.end', notice.id, { title: notice.title });
    return { notice: noticeView(notice) };
  }

  @Delete('notices/:id')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async deleteNotice(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    const existing = await this.findNotice(hotel, id);
    await this.repo.deleteOverride(hotel.id, existing.id);
    await this.ingestion.knowledgeChanged(hotel.id);
    await this.record(hotel, actor, 'kb.notice.delete', existing.id, { title: existing.title });
    return { deleted: true };
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  private async findNotice(hotel: Hotel, id: string): Promise<KnowledgeOverride> {
    const notice = /^[0-9a-f-]{36}$/i.test(id) ? await this.repo.findOverride(hotel.id, id) : null;
    if (!notice) throw new NotFoundException('Notice not found.');
    return notice;
  }

  private async assertNoticeRoom(hotelId: string, exceptId?: string): Promise<void> {
    const open = await this.repo.countOpenOverrides(hotelId, exceptId);
    if (open >= MAX_OPEN_NOTICES) {
      throw new BadRequestException(
        `A hotel can have ${MAX_OPEN_NOTICES} live or scheduled notices at a time. End or delete one first.`,
      );
    }
  }

  /** Audit is a record, not a gate: a failed write never fails the change. */
  private async record(
    hotel: Hotel,
    actor: Actor,
    action: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit
      .record({
        hotelId: hotel.id,
        actorUserId: actor.userId,
        action,
        targetType: action.startsWith('kb.notice') ? 'kb_notice' : 'kb_source',
        targetId,
        metadata: metadata as never,
      })
      .catch((error: Error) => this.logger.warn(`Audit write failed: ${error.message}`));
  }
}

/** Knowledge sources mirrored from the structured content catalogue. */
export const CATALOGUE_KEY_PREFIX = 'content.';

export function isCatalogueKey(externalKey: string): boolean {
  return externalKey.startsWith(CATALOGUE_KEY_PREFIX);
}

/** "Room Rates 2026!" → "doc-room-rates-2026". */
export function documentKey(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70);
  return slug.length >= 2 ? `doc-${slug}` : `doc-${Date.now().toString(36)}`;
}

function catalogueOwned(): BadRequestException {
  return new BadRequestException(
    'This entry comes from the content catalogue and is edited there.',
  );
}

function noticeWindow(
  input: { effectiveFrom?: string | null; effectiveTo?: string | null },
  timeZone: string,
): { effectiveFrom: Date | null; effectiveTo: Date | null } {
  const effectiveFrom = parseNoticeDate(input.effectiveFrom, timeZone, 'start');
  const effectiveTo = parseNoticeDate(input.effectiveTo, timeZone, 'end');
  if (effectiveFrom === undefined) throw new BadRequestException('The start date is not valid.');
  if (effectiveTo === undefined) throw new BadRequestException('The end date is not valid.');
  if (effectiveFrom && effectiveTo && effectiveFrom.getTime() > effectiveTo.getTime()) {
    throw new BadRequestException('The notice ends before it starts.');
  }
  return { effectiveFrom, effectiveTo };
}

function noticeView(notice: KnowledgeOverride) {
  return {
    id: notice.id,
    title: notice.title,
    body: notice.body,
    effectiveFrom: notice.effectiveFrom,
    effectiveTo: notice.effectiveTo,
    state: noticeState(notice),
    updatedAt: notice.updatedAt,
  };
}

function sourceSummary(source: KnowledgeSource) {
  const metadata = asRecord(source.metadata);
  const file = asRecord(metadata.file);
  return {
    id: source.id,
    externalKey: source.externalKey,
    title: source.title,
    type: source.type,
    version: source.version,
    active: source.active,
    status: source.status,
    failureReason: source.failureReason,
    chunks: typeof metadata.chunkCount === 'number' ? metadata.chunkCount : null,
    embeddingProvider:
      typeof metadata.embeddingProvider === 'string' ? metadata.embeddingProvider : null,
    file:
      typeof file.storageKey === 'string'
        ? {
            name: typeof file.fileName === 'string' ? file.fileName : null,
            kind: typeof file.kind === 'string' ? file.kind : null,
            size: typeof file.size === 'number' ? file.size : null,
          }
        : null,
    /** An uploaded document whose text staff have corrected. */
    textEdited: metadata.textEdited === true,
    updatedAt: source.updatedAt,
  };
}

function isDocument(source: KnowledgeSource): boolean {
  return Boolean(asRecord(asRecord(source.metadata).file).storageKey);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(metadata: unknown, key: string): string | null {
  const value = asRecord(metadata)[key];
  return typeof value === 'string' ? value : null;
}
