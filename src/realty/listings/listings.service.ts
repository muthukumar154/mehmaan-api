import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import type { Hotel, Listing, Prisma } from '../../generated/prisma-mongo';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import {
  ListingRepository,
  type ListingData,
} from '../../prisma/mongo/repositories/listing.repository';
import { isDuplicate } from '../../prisma/mongo/repositories/product.repository';
import { ProductSearchQueue } from '../../retail/product-search-queue';
import { type LatLng, resolvePoint } from '../maps-link';
import {
  areasOf,
  CODE_PREFIX,
  codeKeyOf,
  type ListingInput,
  type ListingStatus,
  nextCode,
} from './listing-types';

export type ListingOrigin =
  | { instagramMediaId: string }
  | { externalId: string; externalHash: string; photoSources: string[] };

export interface LandmarkInput {
  name: string;
  aliases: string[];
  url: string;
}

const CANT_READ_LINK =
  'Could not find a map point in that link. In Google Maps, drop a pin, tap Share, and paste the link.';

/** Listings for a real-estate business: the form, codes, map pins and photos. */
@Injectable()
export class ListingsService {
  private readonly logger = new Logger(ListingsService.name);

  constructor(
    private readonly listings: ListingRepository,
    private readonly files: ContentRepository,
    private readonly hotels: HotelRepository,
    private readonly config: ConfigService,
    /** Keeps photo search current; without it, listings are not found by photo. */
    @Optional() private readonly photoSearch?: ProductSearchQueue,
  ) {}

  /** Photos or visibility changed: find-by-photo catches up in the background. */
  changed(shopId: string): void {
    void this.photoSearch?.photosChanged(shopId);
  }

  async list(shop: Pick<Hotel, 'id'>) {
    const all = await this.listings.list(shop.id);
    return this.views(shop.id, all);
  }

  async get(shop: Pick<Hotel, 'id'>, id: string) {
    return (await this.views(shop.id, [await this.require(shop.id, id)]))[0];
  }

  /**
   * `origin`: a draft made from an Instagram post (ListingImportService), or a
   * row of the client's Supabase table (ListingSyncService).
   */
  async create(shop: Pick<Hotel, 'id'>, input: ListingInput, origin?: ListingOrigin) {
    const data = {
      ...(await this.data(shop.id, input)),
      ...(origin && 'instagramMediaId' in origin
        ? { source: 'instagram', instagramMediaId: origin.instagramMediaId }
        : {}),
      ...(origin && 'externalId' in origin
        ? {
            source: 'supabase',
            externalId: origin.externalId,
            externalHash: origin.externalHash,
            photoSources: origin.photoSources,
          }
        : {}),
    };
    // Another run made this one first (unique indexes guard it).
    const taken = async () => {
      if (!origin) return null;
      const existing =
        'instagramMediaId' in origin
          ? await this.listings.byInstagramMedia(shop.id, origin.instagramMediaId)
          : await this.listings.byExternalId(shop.id, origin.externalId);
      return existing ? new ConflictException(`This is already ${existing.code}.`) : null;
    };
    if (input.code) {
      const code = cleanCode(input.code);
      try {
        const listing = await this.listings.create(shop.id, {
          ...data,
          code,
          codeKey: codeKeyOf(code),
        });
        this.changed(shop.id);
        return this.get(shop, listing.id);
      } catch (error) {
        if (isDuplicate(error)) {
          throw (await taken()) ?? new ConflictException(`Code ${code} is already used.`);
        }
        throw error;
      }
    }
    const prefix = CODE_PREFIX[input.kind];
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = nextCode(prefix, await this.listings.codeKeys(shop.id, prefix));
      try {
        const listing = await this.listings.create(shop.id, {
          ...data,
          code,
          codeKey: codeKeyOf(code),
        });
        this.changed(shop.id);
        return this.get(shop, listing.id);
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        const already = await taken();
        if (already) throw already;
      }
    }
    throw new ConflictException('Could not pick a code just now. Try again.');
  }

  /** The form sends the whole listing; the code is changed only when given. */
  async update(shop: Pick<Hotel, 'id'>, id: string, input: ListingInput) {
    const current = await this.require(shop.id, id);
    const data = await this.data(shop.id, input, current);
    const code = input.code ? cleanCode(input.code) : current.code;
    try {
      await this.listings.update(shop.id, id, { ...data, code, codeKey: codeKeyOf(code) });
    } catch (error) {
      if (isDuplicate(error)) throw new ConflictException(`Code ${code} is already used.`);
      throw error;
    }
    this.changed(shop.id);
    return this.get(shop, id);
  }

  /**
   * A synced row changed in Supabase: only the fields its columns fill are
   * written. The owner's own extras (private owner box, nearby areas, a pin
   * when no location column is matched, a status they moved on) stay.
   */
  async applySync(
    shop: Pick<Hotel, 'id'>,
    current: Listing,
    input: ListingInput,
    fields: readonly string[],
    sync: { externalHash: string; photoSources: string[] | null },
  ): Promise<Listing | null> {
    const mapped = new Set(fields);
    const photos = sync.photoSources !== null;
    const full = await this.data(
      shop.id,
      { ...input, photoFileIds: photos ? input.photoFileIds : current.photoFileIds },
      current,
    );
    const patch: Prisma.ListingUpdateInput = { externalHash: sync.externalHash };
    const copy = <K extends keyof typeof full>(...keys: K[]) => {
      for (const key of keys) (patch as Record<string, unknown>)[key] = full[key];
    };
    for (const key of [
      'title',
      'description',
      'kind',
      'bhk',
      'bathrooms',
      'floor',
      'totalFloors',
      'facing',
      'furnishing',
      'parking',
      'amenities',
      'project',
      'builder',
    ] as const) {
      if (mapped.has(key)) copy(key);
    }
    // A rental has no price and a sale no rent: the deal decides both.
    if (mapped.has('deal')) copy('deal', 'price', 'rent', 'deposit');
    else for (const key of ['price', 'rent', 'deposit'] as const) if (mapped.has(key)) copy(key);
    if (mapped.has('maintenance')) copy('maintenance');
    if (mapped.has('code') && input.code) {
      const code = cleanCode(input.code);
      patch.code = code;
      patch.codeKey = codeKeyOf(code);
    }
    const areaKeys = (['builtUp', 'carpet', 'plot'] as const).filter((key) => mapped.has(key));
    if (areaKeys.length) {
      const areas = { builtUp: null, carpet: null, plot: null, ...current.areas };
      for (const key of areaKeys) areas[key] = full.areas?.[key] ?? null;
      patch.areas = areas;
    }
    const addressKeys = (['line1', 'locality', 'city', 'pincode'] as const).filter((key) =>
      mapped.has(key),
    );
    if (addressKeys.length) {
      const address = { ...current.address };
      for (const key of addressKeys) (address as Record<string, unknown>)[key] = full.address[key];
      patch.address = address;
    }
    if (mapped.has('mapUrl') || (mapped.has('lat') && mapped.has('lng'))) copy('pin');
    if (photos) {
      patch.photoFileIds = input.photoFileIds;
      patch.photoSources = sync.photoSources ?? [];
    }
    // Without a status column: a row missing what customers need is hidden,
    // and shown again once complete, unless the owner moved it on (sold, on hold).
    if (mapped.has('status')) patch.status = input.status;
    else if (current.status === 'available' || current.status === 'draft')
      patch.status = input.status;
    try {
      const updated = await this.listings.update(shop.id, current.id, patch);
      this.changed(shop.id);
      return updated;
    } catch (error) {
      if (isDuplicate(error))
        throw new ConflictException(`Code ${input.code ?? ''} is already used.`);
      throw error;
    }
  }

  async setStatus(shop: Pick<Hotel, 'id'>, id: string, status: ListingStatus) {
    if (!(await this.listings.update(shop.id, id, { status }))) throw notFound();
    this.changed(shop.id);
    return this.get(shop, id);
  }

  async remove(shop: Pick<Hotel, 'id'>, id: string): Promise<void> {
    if (!(await this.listings.remove(shop.id, id))) throw notFound();
    this.changed(shop.id);
  }

  /** For the form: shows where a pasted link points before saving. */
  async checkPin(url: string): Promise<LatLng> {
    const point = await this.point(url);
    if (!point) throw new BadRequestException(CANT_READ_LINK);
    return point;
  }

  landmarks(shop: Pick<Hotel, 'realtySettings'>) {
    return shop.realtySettings?.landmarks ?? [];
  }

  async saveLandmarks(shop: Pick<Hotel, 'id'>, input: LandmarkInput[]) {
    const landmarks = [];
    for (const landmark of input) {
      const point = await this.point(landmark.url);
      if (!point) throw new BadRequestException(`${landmark.name}: ${CANT_READ_LINK}`);
      landmarks.push({
        name: landmark.name,
        aliases: landmark.aliases,
        pin: { url: landmark.url, ...point },
      });
    }
    // Only the landmarks: the Instagram check time stays.
    const updated = await this.hotels.update(shop.id, {
      realtySettings: { upsert: { set: { landmarks }, update: { landmarks } } },
    });
    return this.landmarks(updated);
  }

  // ── Internals ───────────────────────────────────────────────────────

  private async data(
    shopId: string,
    input: ListingInput,
    current?: Listing,
  ): Promise<Omit<ListingData, 'code' | 'codeKey'>> {
    await this.checkPhotos(shopId, input.photoFileIds);
    const pin = !input.mapUrl
      ? null
      : current?.pin?.url === input.mapUrl
        ? current.pin
        : await this.pinFor(input.mapUrl);
    const sale = input.deal === 'sale';
    return {
      status: input.status,
      deal: input.deal,
      kind: input.kind,
      subtype: input.subtype,
      title: input.title,
      description: input.description,
      price: sale ? (input.price ?? null) : null,
      rent: sale ? null : (input.rent ?? null),
      deposit: sale ? null : (input.deposit ?? null),
      maintenance: input.maintenance ?? null,
      areas: areasOf(input.areas),
      // A plot has no rooms or floors.
      bhk: input.kind === 'plot' ? null : (input.bhk ?? null),
      bathrooms: input.kind === 'plot' ? null : (input.bathrooms ?? null),
      floor: input.kind === 'plot' ? null : (input.floor ?? null),
      totalFloors: input.kind === 'plot' ? null : (input.totalFloors ?? null),
      facing: input.facing,
      furnishing: input.kind === 'plot' ? null : (input.furnishing ?? null),
      parking: input.parking,
      amenities: input.amenities,
      approvals: input.approvals,
      possession: input.possession ?? null,
      availableFrom: input.availableFrom ?? null,
      project: input.project,
      builder: input.builder,
      address: {
        line1: input.address.line1,
        locality: input.address.locality,
        city: input.address.city,
        pincode: input.address.pincode ?? null,
      },
      nearby: input.nearby,
      pin,
      photoFileIds: input.photoFileIds,
      owner: input.owner ?? null,
    };
  }

  private async pinFor(url: string) {
    const point = await this.point(url);
    if (!point) throw new BadRequestException(CANT_READ_LINK);
    return { url, ...point };
  }

  private async point(url: string): Promise<LatLng | null> {
    try {
      return await resolvePoint(url);
    } catch (error) {
      this.logger.warn(`Map link not followed: ${(error as Error).message}`);
      return null;
    }
  }

  /** The photos must be this business's; they are then kept by the file cleanup. */
  private async checkPhotos(shopId: string, ids: string[]) {
    const found = await this.files.listFiles(shopId, ids);
    if (found.length !== new Set(ids).size)
      throw new BadRequestException('A photo is missing. Upload it again.');
    await this.files.markLinked(ids);
  }

  private async views(shopId: string, listings: Listing[]) {
    const ids = [...new Set(listings.flatMap((listing) => listing.photoFileIds))];
    const files = new Map((await this.files.listFiles(shopId, ids)).map((file) => [file.id, file]));
    return listings.map((listing) => ({
      ...listing,
      photos: listing.photoFileIds.flatMap((fileId) => {
        const file = files.get(fileId);
        return file ? [{ fileId, url: this.config.mediaUrl(file.id, file.originalName) }] : [];
      }),
    }));
  }

  private async require(shopId: string, id: string): Promise<Listing> {
    const listing = await this.listings.find(shopId, id);
    if (!listing) throw notFound();
    return listing;
  }
}

function notFound() {
  return new NotFoundException('Listing not found.');
}

function cleanCode(code: string): string {
  const clean = code.trim().toUpperCase().replace(/\s+/g, '-');
  const key = codeKeyOf(clean);
  if (key.length < 3 || !/[A-Z]/.test(key) || !/\d/.test(key)) {
    throw new BadRequestException('Use letters and numbers for the code, like FL-101.');
  }
  return clean;
}
