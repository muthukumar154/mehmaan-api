import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type {
  ContentAsset,
  ContentCategory,
  ContentItem,
  Conversation,
  Hotel,
  StoredFile,
} from '../generated/prisma-mongo';
import { inspectInput } from '../agent/orchestrator/input-guard';
import { routeTurn } from '../agent/orchestrator/router';
import type { ReplyDecision } from '../agent/reply.schema';
import type { ContentCard, ContentPayload } from '../channels/rich';
import type { ReplyIntent } from '../common/intents';
import { ConfigService } from '../config/config.service';
import { IngestionService, type KbSourceType } from '../knowledge/ingestion.service';
import { CATALOGUE_KEY_PREFIX } from '../knowledge/knowledge.controller';
import { ContentRepository } from '../prisma/mongo/repositories/content.repository';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { matchContent, type Catalogue, type ContentMatch } from './matcher';

/**
 * The hotel's catalogue: categories and items with photos and PDFs.
 *
 * Guests: `answer()` runs before the agents. A clear catalogue question is
 * answered from the catalogue with no model call; anything else returns null
 * and the turn continues as before.
 *
 * Staff (platform admins): CRUD with the item text mirrored into the
 * knowledge base, so the agents can answer detail questions the matcher
 * deliberately hands over ("is the spa open on Sunday?").
 */

export const LIMITS = {
  categoryName: 60,
  categoryDescription: 300,
  itemTitle: 80,
  shortDescription: 120,
  details: 5_000,
  images: 10,
  pdfs: 3,
  categories: 30,
  itemsPerCategory: 50,
} as const;

/** Item text sent to the guest is cut at a sentence near this length. */
const ITEM_REPLY_CHARS = 950;
const CACHE_MS = 30_000;

export interface ContentAnswer {
  decision: ReplyDecision;
  content: ContentPayload;
  match: { kind: 'category' | 'item'; categoryId: string; itemId: string | null };
}

export interface CatalogueView {
  categories: Array<
    ContentCategory & {
      items: Array<
        ContentItem & { assets: Array<ContentAsset & { url: string | null; name: string | null }> }
      >;
    }
  >;
}

type LoadedCatalogue = Catalogue<ContentCategory, ContentItem> & { files: Map<string, StoredFile> };

@Injectable()
export class ContentService {
  private readonly logger = new Logger(ContentService.name);
  private readonly cache = new Map<string, { at: number; value: LoadedCatalogue }>();

  constructor(
    private readonly repo: ContentRepository,
    private readonly hotels: HotelRepository,
    private readonly ingestion: IngestionService,
    private readonly config: ConfigService,
  ) {}

  // ── Guest side ──────────────────────────────────────────────────────

  /**
   * A catalogue answer for this message, or null to let the agents answer.
   * Never throws: a catalogue problem must not cost the guest their reply.
   */
  async answer(input: {
    hotel: Pick<Hotel, 'id' | 'slug' | 'name'>;
    text: string;
    conversation?: Pick<Conversation, 'context'> | null;
  }): Promise<ContentAnswer | null> {
    try {
      if (skipReason(input.text, input.conversation)) return null;
      const catalogue = await this.catalogue(input.hotel.id);
      if (!catalogue.items.length) return null;
      const match = matchContent(input.text, catalogue);
      return match ? this.build(match, catalogue) : null;
    } catch (error) {
      this.logger.warn(
        `Catalogue match failed for ${input.hotel.slug}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /** What the matcher would do with a message; for the admin "test as guest" box. */
  async preview(hotel: Pick<Hotel, 'id'>, text: string) {
    const skipped = skipReason(text, null);
    if (skipped) return { matched: false as const, reason: skipped };
    this.cache.delete(hotel.id);
    const catalogue = await this.catalogue(hotel.id);
    const match = matchContent(text, catalogue);
    if (!match) return { matched: false as const, reason: 'no_match' };
    const answer = this.build(match, catalogue);
    return {
      matched: true as const,
      kind: answer.match.kind,
      reply: answer.decision.reply,
      content: answer.content,
    };
  }

  private build(
    match: ContentMatch<ContentCategory, ContentItem>,
    catalogue: LoadedCatalogue,
  ): ContentAnswer {
    const { category } = match;
    const fileUrl = (fileId: string) => {
      const file = catalogue.files.get(fileId);
      return file ? this.config.mediaUrl(file.id, file.originalName) : null;
    };

    if (match.kind === 'category') {
      const items = match.items;
      const cards: ContentCard[] = items.map((item, index) => {
        const image = item.assets.find((asset) => asset.kind === 'image');
        return {
          id: `c${index + 1}`,
          itemId: item.id,
          title: item.title,
          subtitle: item.shortDescription,
          imageUrl: image ? fileUrl(image.fileId) : null,
          value: `Tell me about ${item.title}`,
        };
      });
      const intro = category.description?.trim()
        ? `${category.description.trim()} Tap Explore on any card for details.`
        : `Here are our ${category.name}. Tap Explore on any card for details.`;
      return {
        decision: decision(categoryReply(category, items), intentFor(category.name), {
          options: items.slice(0, 10).map((item) => ({
            title: item.title,
            value: `Tell me about ${item.title}`,
            description: item.shortDescription || null,
          })),
        }),
        content: {
          kind: 'category',
          categoryId: category.id,
          categoryName: category.name,
          itemIds: items.map((item) => item.id),
          intro,
          cards,
          images: [],
          document: null,
        },
        match: { kind: 'category', categoryId: category.id, itemId: null },
      };
    }

    const item = match.item;
    const images = item.assets
      .filter((asset) => asset.kind === 'image')
      .slice(0, match.wants.photos ? 3 : 1)
      .flatMap((asset) => {
        const url = fileUrl(asset.fileId);
        return url ? [{ url, caption: asset.caption ?? null }] : [];
      });
    const pdf = item.assets.find((asset) => asset.kind === 'pdf');
    const pdfFile = pdf ? catalogue.files.get(pdf.fileId) : undefined;
    const document =
      pdf && pdfFile
        ? {
            url: this.config.mediaUrl(pdfFile.id, pdfFile.originalName),
            filename: pdfFile.originalName,
            label: pdf.caption?.trim() || documentLabel(category.name, item.title),
          }
        : null;

    return {
      decision: decision(itemReply(item), intentFor(category.name)),
      content: {
        kind: 'item',
        categoryId: category.id,
        categoryName: category.name,
        itemIds: [item.id],
        intro: item.title,
        cards: [],
        images,
        document,
      },
      match: { kind: 'item', categoryId: category.id, itemId: item.id },
    };
  }

  private async catalogue(hotelId: string): Promise<LoadedCatalogue> {
    const cached = this.cache.get(hotelId);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;

    const [categories, items] = await Promise.all([
      this.repo.listCategories(hotelId),
      this.repo.listItems(hotelId),
    ]);
    const enabledCategories = categories.filter((category) => category.enabled);
    const enabledIds = new Set(enabledCategories.map((category) => category.id));
    const enabledItems = items.filter((item) => item.enabled && enabledIds.has(item.categoryId));
    const fileIds = [
      ...new Set(enabledItems.flatMap((item) => item.assets.map((asset) => asset.fileId))),
    ];
    const files = new Map(
      (await this.repo.listFiles(hotelId, fileIds)).map((file) => [file.id, file]),
    );

    const value = { categories: enabledCategories, items: enabledItems, files };
    this.cache.set(hotelId, { at: Date.now(), value });
    return value;
  }

  /** Categories with at least one enabled item, in order: the welcome's buttons. */
  async welcomeCategories(hotelId: string): Promise<string[]> {
    const catalogue = await this.catalogue(hotelId);
    const withItems = new Set(catalogue.items.map((item) => item.categoryId));
    return catalogue.categories
      .filter((category) => withItems.has(category.id))
      .map((category) => category.name);
  }

  // ── Staff side ──────────────────────────────────────────────────────

  fileUrl(fileId: string, name: string): string {
    return this.config.mediaUrl(fileId, name);
  }

  async view(hotelId: string): Promise<CatalogueView> {
    const [categories, items] = await Promise.all([
      this.repo.listCategories(hotelId),
      this.repo.listItems(hotelId),
    ]);
    const files = new Map(
      (
        await this.repo.listFiles(hotelId, [
          ...new Set(items.flatMap((item) => item.assets.map((asset) => asset.fileId))),
        ])
      ).map((file) => [file.id, file]),
    );
    return {
      categories: categories.map((category) => ({
        ...category,
        items: items
          .filter((item) => item.categoryId === category.id)
          .map((item) => ({
            ...item,
            assets: item.assets.map((asset) => {
              const file = files.get(asset.fileId);
              return {
                ...asset,
                url: file ? this.config.mediaUrl(file.id, file.originalName) : null,
                name: file?.originalName ?? null,
              };
            }),
          })),
      })),
    };
  }

  async createCategory(
    hotelId: string,
    input: { name: string; description?: string | null; enabled?: boolean },
  ): Promise<ContentCategory> {
    const existing = await this.repo.listCategories(hotelId);
    if (existing.length >= LIMITS.categories) {
      throw new BadRequestException(`A hotel can have at most ${LIMITS.categories} categories.`);
    }
    const base = slugify(input.name);
    if (!base) throw new BadRequestException('Give the category a name with letters or numbers.');
    const taken = new Set(existing.map((category) => category.slug));
    if (
      existing.some((category) => category.name.toLowerCase() === input.name.trim().toLowerCase())
    ) {
      throw new BadRequestException('A category with this name already exists.');
    }
    let slug = base;
    for (let n = 2; taken.has(slug); n += 1) slug = `${base}-${n}`;

    const category = await this.repo.createCategory({
      hotelId,
      slug,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      enabled: input.enabled ?? true,
      sortOrder: nextOrder(existing),
    });
    this.cache.delete(hotelId);
    return category;
  }

  async updateCategory(
    hotel: Pick<Hotel, 'id'>,
    id: string,
    input: { name?: string; description?: string | null; enabled?: boolean },
  ): Promise<ContentCategory> {
    const category = await this.requireCategory(hotel.id, id);
    if (input.name !== undefined) {
      const siblings = await this.repo.listCategories(hotel.id);
      const clash = siblings.some(
        (other) => other.id !== id && other.name.toLowerCase() === input.name?.trim().toLowerCase(),
      );
      if (clash) throw new BadRequestException('A category with this name already exists.');
    }
    const updated = await this.repo.updateCategory(category.id, {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined
        ? { description: input.description?.trim() || null }
        : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    });
    this.cache.delete(hotel.id);
    // The category name is part of every item's knowledge entry.
    await this.syncCategory(hotel.id, updated);
    return updated;
  }

  async deleteCategory(hotel: Pick<Hotel, 'id'>, id: string): Promise<{ items: number }> {
    const category = await this.requireCategory(hotel.id, id);
    const items = await this.repo.listItems(hotel.id, category.id);
    await this.repo.deleteCategory(hotel.id, category.id);
    this.cache.delete(hotel.id);
    for (const item of items) await this.unsync(hotel.id, item.id);
    await this.bumpKb(hotel.id, items.length > 0);
    return { items: items.length };
  }

  async createItem(
    hotel: Pick<Hotel, 'id'>,
    categoryId: string,
    input: ItemInput,
  ): Promise<ContentItem> {
    const category = await this.requireCategory(hotel.id, categoryId);
    const siblings = await this.repo.listItems(hotel.id, category.id);
    if (siblings.length >= LIMITS.itemsPerCategory) {
      throw new BadRequestException(
        `A category can have at most ${LIMITS.itemsPerCategory} items.`,
      );
    }
    const assets = await this.checkAssets(hotel.id, input.assets ?? []);
    const item = await this.repo.createItem({
      hotelId: hotel.id,
      categoryId: category.id,
      title: input.title.trim(),
      shortDescription: input.shortDescription.trim(),
      details: input.details?.trim() ?? '',
      enabled: input.enabled ?? true,
      sortOrder: nextOrder(siblings),
      assets,
    });
    await this.repo.markLinked(assets.map((asset) => asset.fileId));
    this.cache.delete(hotel.id);
    await this.sync(hotel.id, category, item);
    return item;
  }

  async updateItem(
    hotel: Pick<Hotel, 'id'>,
    id: string,
    input: Partial<ItemInput>,
  ): Promise<ContentItem> {
    const item = await this.requireItem(hotel.id, id);
    const assets = input.assets ? await this.checkAssets(hotel.id, input.assets) : undefined;
    const updated = await this.repo.updateItem(item.id, {
      ...(input.title !== undefined ? { title: input.title.trim() } : {}),
      ...(input.shortDescription !== undefined
        ? { shortDescription: input.shortDescription.trim() }
        : {}),
      ...(input.details !== undefined ? { details: input.details?.trim() ?? '' } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(assets ? { assets } : {}),
    });
    if (assets) await this.repo.markLinked(assets.map((asset) => asset.fileId));
    this.cache.delete(hotel.id);
    const category = await this.requireCategory(hotel.id, updated.categoryId);
    await this.sync(hotel.id, category, updated);
    return updated;
  }

  async deleteItem(hotel: Pick<Hotel, 'id'>, id: string): Promise<void> {
    const item = await this.requireItem(hotel.id, id);
    await this.repo.deleteItem(hotel.id, item.id);
    this.cache.delete(hotel.id);
    await this.unsync(hotel.id, item.id);
    await this.bumpKb(hotel.id, true);
  }

  /** Sets display order from the given id lists; unknown ids are refused. */
  async reorder(
    hotelId: string,
    input: { categoryIds?: string[]; itemIds?: string[] },
  ): Promise<void> {
    if (input.categoryIds) {
      const own = new Set((await this.repo.listCategories(hotelId)).map((category) => category.id));
      if (input.categoryIds.some((id) => !own.has(id)))
        throw new NotFoundException('Category not found.');
      for (const [index, id] of input.categoryIds.entries()) {
        await this.repo.updateCategory(id, { sortOrder: (index + 1) * 10 });
      }
    }
    if (input.itemIds) {
      const own = new Set((await this.repo.listItems(hotelId)).map((item) => item.id));
      if (input.itemIds.some((id) => !own.has(id))) throw new NotFoundException('Item not found.');
      for (const [index, id] of input.itemIds.entries()) {
        await this.repo.updateItem(id, { sortOrder: (index + 1) * 10 });
      }
    }
    this.cache.delete(hotelId);
  }

  private async checkAssets(hotelId: string, assets: ItemInput['assets']): Promise<ContentAsset[]> {
    const list = assets ?? [];
    const images = list.filter((asset) => asset.kind === 'image').length;
    const pdfs = list.filter((asset) => asset.kind === 'pdf').length;
    if (images > LIMITS.images)
      throw new BadRequestException(`At most ${LIMITS.images} photos per item.`);
    if (pdfs > LIMITS.pdfs) throw new BadRequestException(`At most ${LIMITS.pdfs} PDFs per item.`);
    const ids = [...new Set(list.map((asset) => asset.fileId))];
    if (ids.length !== list.length)
      throw new BadRequestException('The same file is attached twice.');

    const files = new Map((await this.repo.listFiles(hotelId, ids)).map((file) => [file.id, file]));
    return list.map((asset) => {
      const file = files.get(asset.fileId);
      // Another hotel's file id looks exactly like a missing one.
      if (!file) throw new BadRequestException('An attached file was not found. Upload it again.');
      if (file.kind !== asset.kind)
        throw new BadRequestException('An attached file has the wrong type.');
      return { fileId: file.id, kind: file.kind, caption: asset.caption?.trim() || null };
    });
  }

  private async requireCategory(hotelId: string, id: string): Promise<ContentCategory> {
    const category = await this.repo.findCategory(hotelId, id);
    if (!category) throw new NotFoundException('Category not found.');
    return category;
  }

  private async requireItem(hotelId: string, id: string): Promise<ContentItem> {
    const item = await this.repo.findItem(hotelId, id);
    if (!item) throw new NotFoundException('Item not found.');
    return item;
  }

  // ── Knowledge base mirror ───────────────────────────────────────────

  /** Enabled item in an enabled category → a knowledge entry; anything else → none. */
  private async sync(hotelId: string, category: ContentCategory, item: ContentItem): Promise<void> {
    try {
      if (!category.enabled || !item.enabled) {
        await this.unsync(hotelId, item.id);
        await this.bumpKb(hotelId, true);
        return;
      }
      const result = await this.ingestion.ingest({
        hotelId,
        type: kbTypeFor(category.name),
        externalKey: catalogueKey(item.id),
        title: `${category.name} · ${item.title}`,
        body: knowledgeBody(category, item),
        metadata: { source: 'content', categoryId: category.id, itemId: item.id },
      });
      await this.bumpKb(hotelId, !result.reused);
    } catch (error) {
      // The catalogue save stands; the agents just will not see this item yet.
      this.logger.warn(
        `Knowledge sync failed for content item ${item.id}: ${(error as Error).message}`,
      );
    }
  }

  private async syncCategory(hotelId: string, category: ContentCategory): Promise<void> {
    for (const item of await this.repo.listItems(hotelId, category.id)) {
      await this.sync(hotelId, category, item);
    }
  }

  private async unsync(hotelId: string, itemId: string): Promise<void> {
    try {
      await this.ingestion.remove(hotelId, catalogueKey(itemId));
    } catch (error) {
      this.logger.warn(
        `Knowledge removal failed for content item ${itemId}: ${(error as Error).message}`,
      );
    }
  }

  private async bumpKb(hotelId: string, changed: boolean): Promise<void> {
    if (!changed) return;
    try {
      await this.hotels.bumpKbVersion(hotelId);
    } catch (error) {
      this.logger.warn(`KB version bump failed for ${hotelId}: ${(error as Error).message}`);
    }
  }
}

export interface ItemInput {
  title: string;
  shortDescription: string;
  details?: string | null;
  enabled?: boolean;
  assets?: Array<{ fileId: string; kind: 'image' | 'pdf'; caption?: string | null }>;
}

// ── helpers (pure) ─────────────────────────────────────────────────────

/**
 * Why the catalogue must not answer this message, or null when it may.
 * Booking, complaints, requests for a person and greetings belong to the
 * agents, as does anything the input guard would block.
 */
export function skipReason(
  text: string,
  conversation?: Pick<Conversation, 'context'> | null,
): string | null {
  if (inspectInput(text).block) return 'guard';
  // "Which restaurants are available" is a browse, not a booking request.
  const route = routeTurn({
    message: text.replace(/\bavailable\b/gi, ' '),
    stage: conversation?.context?.stage ?? null,
    pendingFields: conversation?.context?.pendingFields ?? null,
  });
  if (route.primary === 'escalation') return 'escalation';
  if (route.primary === 'smalltalk') return 'smalltalk';
  if (route.primary === 'booking')
    return route.source === 'sticky' ? 'booking_in_progress' : 'booking';
  return null;
}

export function catalogueKey(itemId: string): string {
  return `${CATALOGUE_KEY_PREFIX}${itemId}`;
}

export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

const DINING =
  /\b(restaurant|restaurants|dining|food|bar|bars|cafe|cafes|menu|menus|cuisine|eat)\b/i;
const ROOMS = /\b(room|rooms|suite|suites|stay|accommodation|villa|villas|cottage|cottages)\b/i;
const AMENITIES =
  /\b(spa|pool|gym|fitness|amenit\w*|facilit\w*|wellness|activit\w*|experience\w*)\b/i;
const LOCATION = /\b(nearby|near|attraction\w*|sightseeing|places|explore|local)\b/i;

export function intentFor(categoryName: string): ReplyIntent {
  if (ROOMS.test(categoryName)) return 'rooms';
  if (DINING.test(categoryName)) return 'dining';
  if (AMENITIES.test(categoryName)) return 'amenities';
  if (LOCATION.test(categoryName)) return 'location';
  return 'other';
}

function kbTypeFor(categoryName: string): KbSourceType {
  const intent = intentFor(categoryName);
  if (
    intent === 'rooms' ||
    intent === 'dining' ||
    intent === 'amenities' ||
    intent === 'location'
  ) {
    return intent;
  }
  return 'other';
}

function documentLabel(categoryName: string, title: string): string {
  return DINING.test(categoryName) ? `${title} menu (PDF)` : `${title} brochure (PDF)`;
}

function decision(
  reply: string,
  intent: ReplyIntent,
  extra: Partial<Pick<ReplyDecision, 'options'>> = {},
): ReplyDecision {
  return {
    reply,
    intent,
    confidence: 1,
    needsHuman: false,
    handoffReason: null,
    askedQuestion: null,
    booking: null,
    options: extra.options ?? [],
    cta: null,
    bookingForm: null,
  };
}

/** "Here are our Restaurants:" and one line per item, within the reply limit. */
export function categoryReply(category: ContentCategory, items: ContentItem[]): string {
  const head = `Here are our ${category.name}:`;
  const tail = 'Ask me about any of them for details.';
  const lines: string[] = [];
  let length = head.length + tail.length + 4;
  for (const item of items) {
    const line = item.shortDescription
      ? `• ${item.title} — ${item.shortDescription}`
      : `• ${item.title}`;
    if (length + line.length + 1 > 1_150) {
      lines.push(`• …and ${items.length - lines.length} more`);
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return `${head}\n${lines.join('\n')}\n\n${tail}`;
}

/** Title, then the details (or the card text), cut at a sentence end. */
export function itemReply(
  item: Pick<ContentItem, 'title' | 'shortDescription' | 'details'>,
): string {
  const text = (item.details?.trim() || item.shortDescription).trim();
  return `${item.title}\n\n${cutAtSentence(text, ITEM_REPLY_CHARS)}`;
}

export function cutAtSentence(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(
    cut.lastIndexOf('. '),
    cut.lastIndexOf('.\n'),
    cut.lastIndexOf('! '),
    cut.lastIndexOf('? '),
  );
  if (end > max * 0.5) return cut.slice(0, end + 1).trim();
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > 0 ? space : max).trim()}…`;
}

function knowledgeBody(category: ContentCategory, item: ContentItem): string {
  const parts = [`# ${item.title}`, `Category: ${category.name}`];
  if (category.description) parts.push(category.description);
  parts.push(item.shortDescription);
  if (item.details.trim()) parts.push(item.details.trim());
  // Ingestion needs at least a sentence; a bare title is padded with its category.
  return parts.join('\n\n').padEnd(20, '.');
}

function nextOrder(rows: Array<{ sortOrder: number }>): number {
  return rows.reduce((max, row) => Math.max(max, row.sortOrder), 0) + 10;
}
