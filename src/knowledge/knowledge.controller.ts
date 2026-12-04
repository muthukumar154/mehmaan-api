import {
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import type { Hotel } from '../generated/prisma-mongo';
import { CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { IngestionService } from './ingestion.service';
import {
  ingestSourceSchema,
  searchQuerySchema,
  type IngestSourceBody,
  type SearchQuery,
} from './knowledge.schemas';
import { KnowledgeRepository } from './knowledge.repository';
import { RetrievalService } from './retrieval.service';

@Controller('api/hotels/:slug/kb')
export class KnowledgeController {
  private readonly logger = new Logger(KnowledgeController.name);

  constructor(
    private readonly hotels: HotelRepository,
    private readonly repo: KnowledgeRepository,
    private readonly ingestion: IngestionService,
    private readonly retrieval: RetrievalService,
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

  @Get('sources')
  @RequirePermission('kb:read')
  @HotelScoped()
  async listSources(@CurrentHotel() hotel: Hotel) {
    const sources = await this.repo.listSources(hotel.id);
    const latest = new Map<string, (typeof sources)[number]>();

    for (const source of sources) {
      if (!latest.has(source.externalKey)) latest.set(source.externalKey, source);
    }

    return {
      sources: [...latest.values()].map((source) => {
        const metadata = (source.metadata ?? {}) as Record<string, unknown>;
        return {
          id: source.id,
          externalKey: source.externalKey,
          title: source.title,
          type: source.type,
          version: source.version,
          active: source.active,
          chunks: typeof metadata.chunkCount === 'number' ? metadata.chunkCount : null,
          embeddingProvider:
            typeof metadata.embeddingProvider === 'string' ? metadata.embeddingProvider : null,
          updatedAt: source.updatedAt,
        };
      }),
      totalVersions: sources.length,
    };
  }

  /** One source with its text, for the editor. */
  @Get('sources/:externalKey')
  @RequirePermission('kb:read')
  @HotelScoped()
  async getSource(@CurrentHotel() hotel: Hotel, @Param('externalKey') externalKey: string) {
    const source = await this.repo.latestSource(hotel.id, externalKey);
    if (!source) throw new NotFoundException('Source not found.');

    const metadata = (source.metadata ?? {}) as Record<string, unknown>;
    const stored = typeof metadata.body === 'string' ? metadata.body : null;
    const body = stored ?? (await this.repo.chunkTexts(source.id)).join('\n\n');

    return {
      source: {
        id: source.id,
        externalKey: source.externalKey,
        title: source.title,
        type: source.type,
        version: source.version,
        active: source.active,
        body,
        // 'chunks' means the text was rebuilt and may differ slightly in spacing.
        bodySource: stored ? 'stored' : 'chunks',
        updatedAt: source.updatedAt,
      },
    };
  }

  @Post('sources')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async ingest(
    @CurrentHotel() hotel: Hotel,
    @Body(new ZodPipe(ingestSourceSchema, 'body')) body: IngestSourceBody,
  ) {
    const result = await this.ingestion.ingest({
      hotelId: hotel.id,
      type: body.type,
      externalKey: body.externalKey,
      title: body.title,
      body: body.body,
      metadata: body.metadata,
    });

    if (!result.reused) await this.touchKbVersion(hotel.id);

    return result;
  }

  @Delete('sources/:externalKey')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async remove(@CurrentHotel() hotel: Hotel, @Param('externalKey') externalKey: string) {
    const result = await this.ingestion.remove(hotel.id, externalKey);
    if (result.retiredVersions > 0) await this.touchKbVersion(hotel.id);
    return result;
  }

  /**
   * kbVersion lives on the Mongo hotel document and is only a cache hint, so a
   * failed bump must not fail an ingestion that already succeeded.
   */
  private async touchKbVersion(hotelId: string): Promise<void> {
    try {
      await this.hotels.bumpKbVersion(hotelId);
    } catch (error) {
      this.logger.warn(`KB version bump failed for ${hotelId}: ${(error as Error).message}`);
    }
  }
}
