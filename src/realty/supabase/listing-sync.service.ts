import {
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Hotel, Prisma } from '../../generated/prisma-mongo';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import { HotelSecretService } from '../../hotels/hotel-secret.service';
import { industryOf } from '../../hotels/industry';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { ListingRepository } from '../../prisma/mongo/repositories/listing.repository';
import { ListingsService } from '../listings/listings.service';
import { downloadPhoto, storePhotos } from '../photo-copy';
import {
  guessMapping,
  mappingSchema,
  rowHash,
  rowToInput,
  type Mapping,
  type Row,
} from './mapping';
import {
  checkName,
  checkProjectUrl,
  MAX_ROWS,
  PAGE_SIZE,
  SUPABASE_SOURCE,
  type SupabaseConnection,
  type SupabaseSource,
} from './supabase-source';

const SYNC_EVERY_MS = 10 * 60 * 1_000;
const FIRST_SYNC_AFTER_MS = 2 * 60 * 1_000;
const SAMPLE = 5;
const MAX_PROBLEMS = 20;
/** A hidden row remembers its status: "gone:<status>". */
const GONE = 'gone:';

export interface SyncResult {
  created: number;
  updated: number;
  unchanged: number;
  /** Rows no longer in Supabase: their listings became drafts. */
  hidden: number;
  /** Rows back in Supabase: their listings shown again. */
  restored: number;
  failed: number;
  problems: string[];
}

export interface SupabaseStatus {
  connected: boolean;
  url: string | null;
  table: string | null;
  idColumn: string | null;
  mapping: Mapping | null;
  enabled: boolean;
  /** Never the key itself. */
  keySaved: boolean;
  lastSyncAt: string | null;
  lastResult: SyncResult | null;
}

/**
 * Real estate: listings kept in step with the client's own Supabase table.
 * The owner connects it, checks how columns match our fields, and from then
 * on it syncs every 10 minutes (and on demand). Supabase stays where the
 * client edits; we only read it.
 */
@Injectable()
export class ListingSyncService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ListingSyncService.name);
  private timers: NodeJS.Timeout[] = [];
  private readonly busy = new Set<string>();

  constructor(
    private readonly hotels: HotelRepository,
    private readonly secrets: HotelSecretService,
    private readonly listings: ListingRepository,
    private readonly listingsService: ListingsService,
    private readonly files: ContentRepository,
    @Inject(SUPABASE_SOURCE) private readonly source: SupabaseSource,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  /** Replaced in tests. */
  download: (url: string) => Promise<{ bytes: Buffer } | null> = downloadPhoto;

  onApplicationBootstrap(): void {
    const run = () =>
      void this.sweep().catch((error: Error) => {
        this.logger.warn(`Supabase listing sync failed: ${error.message}`);
      });
    this.timers = [setTimeout(run, FIRST_SYNC_AFTER_MS), setInterval(run, SYNC_EVERY_MS)];
    for (const timer of this.timers) timer.unref();
  }

  onModuleDestroy(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  async sweep(): Promise<void> {
    const all = await this.hotels.list({ status: 'active', take: 1_000 });
    for (const shop of all) {
      if (industryOf(shop) !== 'realty' || !shop.realtySettings?.supabase?.enabled) continue;
      try {
        await this.sync(shop);
      } catch (error) {
        this.logger.warn(`Supabase sync for ${shop.slug}: ${(error as Error).message}`);
      }
    }
  }

  // ── Connecting and matching ─────────────────────────────────────────

  status(shop: Hotel, keySaved: boolean): SupabaseStatus {
    const settings = shop.realtySettings?.supabase ?? null;
    return {
      connected: Boolean(settings),
      url: settings?.url ?? null,
      table: settings?.table ?? null,
      idColumn: settings?.idColumn ?? null,
      mapping: (settings?.mapping as Mapping | null) ?? null,
      enabled: settings?.enabled ?? false,
      keySaved,
      lastSyncAt: settings?.lastSyncAt?.toISOString() ?? null,
      lastResult: (settings?.lastResult as SyncResult | null) ?? null,
    };
  }

  async statusOf(shop: Hotel): Promise<SupabaseStatus> {
    return this.status(shop, Boolean(await this.secrets.reveal(shop.id, 'supabase.listingsKey')));
  }

  /** Tries the read, then saves the connection. A new key may be left out to keep the saved one. */
  async connect(shop: Hotel, input: { url: string; table: string; key: string | null }) {
    const url = checkProjectUrl(input.url);
    const table = checkName(input.table, 'The table');
    const key = input.key?.trim() || (await this.secrets.reveal(shop.id, 'supabase.listingsKey'));
    if (!key) throw new ConflictException('Paste the service_role key.');
    await this.source.rows({ url, table, key }, 0, 1);
    if (input.key?.trim()) await this.secrets.setValue(shop.id, 'supabase.listingsKey', key);
    const current = shop.realtySettings?.supabase;
    const same = current?.url === url && current.table === table;
    const supabase = {
      url,
      table,
      // Another table needs its columns matched again.
      idColumn: same ? (current?.idColumn ?? null) : null,
      mapping: same ? (current?.mapping ?? undefined) : undefined,
      enabled: same ? (current?.enabled ?? false) : false,
      lastSyncAt: current?.lastSyncAt ?? null,
      lastResult: current?.lastResult ?? undefined,
    };
    const updated = await this.saveSettings(shop, supabase);
    return this.statusOf(updated);
  }

  /** Columns, a few rows, and a first guess of the match, for the matching screen. */
  async columns(shop: Hotel) {
    const connection = await this.connection(shop);
    const rows = await this.source.rows(connection, 0, 20);
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    const guess = guessMapping(columns, rows);
    const settings = shop.realtySettings?.supabase;
    return {
      columns,
      sample: rows.slice(0, SAMPLE),
      /** What was saved, else the guess. */
      mapping: (settings?.mapping as Mapping | null) ?? guess.mapping,
      idColumn: settings?.idColumn ?? guess.idColumn,
      guessed: guess,
    };
  }

  /** A few rows read with this match: what they would become. Saves nothing. */
  async preview(shop: Hotel, mapping: Mapping) {
    const connection = await this.connection(shop);
    const rows = await this.source.rows(connection, 0, SAMPLE);
    return {
      rows: rows.map((row) => {
        const result = rowToInput(row, mapping);
        return { input: result.input, photoUrls: result.photoUrls, problems: result.problems };
      }),
    };
  }

  /** Saves the match and turns the sync on. */
  async saveMapping(shop: Hotel, input: { mapping: Mapping; idColumn: string }) {
    const settings = shop.realtySettings?.supabase;
    if (!settings) throw new ConflictException('Connect Supabase first.');
    const mapping = mappingSchema.parse(input.mapping);
    const updated = await this.saveSettings(shop, {
      ...settings,
      idColumn: checkName(input.idColumn, 'The id column'),
      mapping: mapping,
      enabled: true,
    });
    return this.statusOf(updated);
  }

  /** Stops syncing and forgets the key. The listings stay. */
  async disconnect(shop: Hotel): Promise<void> {
    await this.secrets.clearValue(shop.id, 'supabase.listingsKey');
    await this.hotels.update(shop.id, {
      realtySettings: {
        upsert: { set: { landmarks: [], supabase: null }, update: { supabase: null } },
      },
    });
  }

  // ── The sync ────────────────────────────────────────────────────────

  async sync(shop: Hotel): Promise<SyncResult> {
    const settings = shop.realtySettings?.supabase;
    if (!settings?.enabled || !settings.idColumn || !settings.mapping) {
      throw new ConflictException('Match the columns first.');
    }
    if (this.busy.has(shop.id)) throw new ConflictException('A sync is already running.');
    this.busy.add(shop.id);
    try {
      const result = await this.run(shop, settings.idColumn, settings.mapping as Mapping);
      await this.saveSettings(shop, {
        ...settings,
        lastSyncAt: new Date(),
        lastResult: result as unknown as Prisma.InputJsonValue,
      });
      if (result.created || result.updated || result.hidden || result.restored || result.failed) {
        this.logger.log(
          `Supabase sync for ${shop.slug}: ${result.created} new, ${result.updated} changed, ${result.hidden} hidden, ${result.restored} back, ${result.failed} failed`,
        );
      }
      return result;
    } finally {
      this.busy.delete(shop.id);
    }
  }

  private async run(shop: Hotel, idColumn: string, mapping: Mapping): Promise<SyncResult> {
    const connection = await this.connection(shop);
    const result: SyncResult = {
      created: 0,
      updated: 0,
      unchanged: 0,
      hidden: 0,
      restored: 0,
      failed: 0,
      problems: [],
    };
    const note = (id: string, problem: string) => {
      if (result.problems.length < MAX_PROBLEMS) result.problems.push(`Row ${id}: ${problem}`);
    };

    const rows: Row[] = [];
    for (let from = 0; from < MAX_ROWS; from += PAGE_SIZE) {
      const page = await this.source.rows(connection, from, PAGE_SIZE, idColumn);
      rows.push(...page);
      if (page.length < PAGE_SIZE) break;
    }
    const existing = new Map(
      (await this.listings.synced(shop.id)).map((listing) => [
        listing.externalId as string,
        listing,
      ]),
    );
    const seen = new Set<string>();

    for (const row of rows) {
      const raw = row[idColumn];
      const id = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
      if (!id) {
        result.failed += 1;
        if (result.problems.length < MAX_PROBLEMS)
          result.problems.push(`A row has no ${idColumn}.`);
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const read = rowToInput(row, mapping);
      for (const problem of read.problems) note(id, problem);
      if (!read.input) {
        result.failed += 1;
        continue;
      }
      const hash = rowHash(read);
      const current = existing.get(id);
      try {
        if (!current) {
          const photoFileIds = await this.copyPhotos(shop, id, read.photoUrls);
          await this.listingsService.create(
            shop,
            { ...read.input, photoFileIds },
            { externalId: id, externalHash: hash, photoSources: read.photoUrls },
          );
          result.created += 1;
          continue;
        }
        const gone = current.externalHash?.startsWith(GONE) ?? false;
        if (!gone && current.externalHash === hash) {
          result.unchanged += 1;
          continue;
        }
        const photosChanged =
          read.fields.includes('photos') && !sameList(current.photoSources, read.photoUrls);
        const photoFileIds = photosChanged
          ? await this.copyPhotos(shop, id, read.photoUrls)
          : current.photoFileIds;
        // Back from hidden: the status it had before, unless the row says otherwise.
        const before = gone ? (current.externalHash as string).slice(GONE.length) : null;
        await this.listingsService.applySync(
          shop,
          before ? { ...current, status: before } : current,
          { ...read.input, photoFileIds },
          read.fields,
          { externalHash: hash, photoSources: photosChanged ? read.photoUrls : null },
        );
        if (gone) result.restored += 1;
        else result.updated += 1;
      } catch (error) {
        result.failed += 1;
        note(id, error instanceof HttpException ? error.message : 'could not be saved.');
        if (!(error instanceof HttpException)) {
          this.logger.warn(`Supabase row ${id} (${shop.slug}): ${(error as Error).message}`);
        }
      }
    }

    // Rows no longer there: hidden (as drafts), never deleted.
    if (rows.length < MAX_ROWS) {
      for (const [id, listing] of existing) {
        if (seen.has(id) || listing.externalHash?.startsWith(GONE)) continue;
        await this.listings.update(shop.id, listing.id, {
          status: 'draft',
          externalHash: `${GONE}${listing.status}`,
        });
        result.hidden += 1;
      }
      if (result.hidden) this.listingsService.changed(shop.id);
    }
    return result;
  }

  private async copyPhotos(shop: Hotel, id: string, urls: string[]): Promise<string[]> {
    if (!urls.length) return [];
    const downloads = await Promise.all(urls.map((url) => this.download(url)));
    const safeId = id.replace(/[^\w-]/g, '').slice(0, 40) || 'row';
    return storePhotos(
      shop.id,
      downloads.map((file, index) =>
        file ? { bytes: file.bytes, name: `supabase-${safeId}-${index + 1}` } : null,
      ),
      { files: this.files, storage: this.storage, logger: this.logger },
    );
  }

  private async connection(shop: Hotel): Promise<SupabaseConnection> {
    const settings = shop.realtySettings?.supabase;
    const key = settings ? await this.secrets.reveal(shop.id, 'supabase.listingsKey') : null;
    if (!settings || !key) throw new ConflictException('Connect Supabase first.');
    return { url: settings.url, table: settings.table, key };
  }

  private async saveSettings(
    shop: Hotel,
    supabase: Prisma.RealtySupabaseCreateInput,
  ): Promise<Hotel> {
    return this.hotels.update(shop.id, {
      realtySettings: {
        upsert: { set: { landmarks: [], supabase }, update: { supabase: { set: supabase } } },
      },
    });
  }
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
