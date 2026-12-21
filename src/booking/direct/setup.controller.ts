import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import type { Hotel, Prisma } from '../../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import { ConfigService } from '../../config/config.service';
import { checkUpload, safeFileName } from '../../content/files';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { isValidDate } from './dates';
import { GSTIN_PATTERN, POLICY_LIMITS } from './policy';
import { BookingSetupService, SETUP_LIMITS } from './setup.service';

// ── Validation ──────────────────────────────────────────────────────────
// Money is integer paise. ₹10,00,000 a night is the ceiling.

const MAX_PAISE = 100_000_000;
const paise = z.number().int().min(0).max(MAX_PAISE);
const fileId = z.string().regex(/^[a-f0-9]{32}$/);
const id = z.string().min(1).max(64);
const date = z.string().refine(isValidDate, 'Use a date like 2027-01-31.');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 14:00.');
const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const roomTypeFields = {
  name: z.string().trim().min(2).max(60),
  description: nullableText(1_000),
  photoFileIds: z.array(fileId).max(SETUP_LIMITS.photos),
  baseOccupancy: z.number().int().min(1).max(12),
  maxAdults: z.number().int().min(1).max(12),
  maxChildren: z.number().int().min(0).max(6),
  maxOccupancy: z.number().int().min(1).max(16),
  totalUnits: z.number().int().min(1).max(500),
  bedType: nullableText(60),
  sizeSqft: z
    .number()
    .int()
    .min(50)
    .max(20_000)
    .nullish()
    .transform((v) => v ?? null),
  amenities: z.array(z.string().trim().min(1).max(40)).max(SETUP_LIMITS.amenities),
  active: z.boolean(),
};
const roomTypeCreate = z
  .object({
    ...roomTypeFields,
    photoFileIds: roomTypeFields.photoFileIds.default([]),
    amenities: roomTypeFields.amenities.default([]),
    maxChildren: roomTypeFields.maxChildren.default(0),
    active: roomTypeFields.active.default(true),
  })
  .strict();
const roomTypePatch = z.object(roomTypeFields).partial().strict();

const cancellation = z
  .object({
    nonRefundable: z.boolean(),
    tiers: z
      .array(
        z
          .object({
            daysBefore: z.number().int().min(1).max(365),
            chargeType: z.enum(['percent', 'nights']),
            value: z.number().int().min(1).max(100),
          })
          .strict(),
      )
      .max(5),
  })
  .strict();

const ratePlanFields = {
  roomTypeId: id,
  name: z.string().trim().min(2).max(60),
  mealPlan: z.enum(['EP', 'CP', 'MAP', 'AP']),
  basePrice: paise.min(100),
  weekendPrice: paise
    .min(100)
    .nullish()
    .transform((v) => v ?? null),
  weekendDays: z.array(z.number().int().min(0).max(6)).max(7),
  extraAdultPrice: paise,
  childPrice: paise,
  cancellation,
  active: z.boolean(),
};
const ratePlanCreate = z
  .object({
    ...ratePlanFields,
    weekendDays: ratePlanFields.weekendDays.default([5, 6]),
    extraAdultPrice: paise.default(0),
    childPrice: paise.default(0),
    cancellation: cancellation.default({ nonRefundable: false, tiers: [] }),
    active: ratePlanFields.active.default(true),
  })
  .strict();
const ratePlanPatch = z.object(ratePlanFields).partial().strict();

const range = {
  from: date,
  to: date,
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
};
const rateEdit = z
  .object({
    ...range,
    ratePlanIds: z.array(id).min(1).max(50),
    price: paise.min(100).nullable().optional(),
    extraAdultPrice: paise.nullable().optional(),
    childPrice: paise.nullable().optional(),
    closed: z.boolean().optional(),
  })
  .strict();
const inventoryEdit = z
  .object({ ...range, roomTypeId: id, blocked: z.number().int().min(0).max(500) })
  .strict();
const calendarQuery = z.object({ from: date, to: date }).strict();
const reorder = z.object({ ids: z.array(id).max(SETUP_LIMITS.roomTypes) }).strict();

const policyPatch = z
  .object({
    // Platform admin only.
    enabled: z.boolean(),
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .regex(GSTIN_PATTERN, 'That is not a valid GSTIN.')
      .nullish()
      .transform((v) => v ?? null),
    legalName: nullableText(120),
    // Hotel owner.
    holdHours: z.number().int().min(POLICY_LIMITS.holdHours.min).max(POLICY_LIMITS.holdHours.max),
    checkInTime: time,
    checkOutTime: time,
    child: z
      .object({
        freeUnderAge: z.number().int().min(0).max(17),
        childMaxAge: z.number().int().min(0).max(17),
      })
      .strict(),
    maxRoomsPerBooking: z
      .number()
      .int()
      .min(POLICY_LIMITS.maxRoomsPerBooking.min)
      .max(POLICY_LIMITS.maxRoomsPerBooking.max),
    maxNights: z.number().int().min(POLICY_LIMITS.maxNights.min).max(POLICY_LIMITS.maxNights.max),
    bookingWindowDays: z
      .number()
      .int()
      .min(POLICY_LIMITS.bookingWindowDays.min)
      .max(POLICY_LIMITS.bookingWindowDays.max),
  })
  .partial()
  .strict();

const ADMIN_ONLY_POLICY_FIELDS = ['enabled', 'gstin', 'legalName'] as const;

/**
 * Setup of the direct booking engine for one hotel. The platform admin and
 * the hotel owner share these routes; adding or deleting room types and the
 * admin-only booking settings need `platform:manage`.
 */
@Controller('api/hotels/:slug/booking-engine')
@HotelScoped()
@ForIndustry('hotel')
export class BookingSetupController {
  constructor(
    private readonly setup: BookingSetupService,
    private readonly files: ContentRepository,
    private readonly audit: AuditLogRepository,
    private readonly config: ConfigService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('hotel:read')
  view(@CurrentHotel() hotel: Hotel) {
    return this.setup.view(hotel);
  }

  // ── Room types ────────────────────────────────────────────────────────

  @Post('room-types')
  @RequirePermission('platform:manage')
  async createRoomType(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(roomTypeCreate, 'room type')) body: z.infer<typeof roomTypeCreate>,
  ) {
    const roomType = await this.setup.createRoomType(hotel, body);
    await this.record(hotel, actor, 'booking.room_type.create', 'room_type', roomType.id, {
      name: roomType.name,
      totalUnits: roomType.totalUnits,
    });
    return this.setup.view(hotel);
  }

  @Patch('room-types/:id')
  @RequirePermission('rooms:manage')
  async updateRoomType(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') roomTypeId: string,
    @Body(new ZodPipe(roomTypePatch, 'room type')) body: z.infer<typeof roomTypePatch>,
  ) {
    await this.setup.updateRoomType(hotel, roomTypeId, body);
    await this.record(hotel, actor, 'booking.room_type.update', 'room_type', roomTypeId, {
      fields: Object.keys(body),
      ...(body.totalUnits !== undefined ? { totalUnits: body.totalUnits } : {}),
    });
    return this.setup.view(hotel);
  }

  @Delete('room-types/:id')
  @RequirePermission('platform:manage')
  async deleteRoomType(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') roomTypeId: string,
  ) {
    const result = await this.setup.deleteRoomType(hotel, roomTypeId);
    await this.record(hotel, actor, 'booking.room_type.delete', 'room_type', roomTypeId, result);
    return this.setup.view(hotel);
  }

  @Post('room-types/reorder')
  @HttpCode(200)
  @RequirePermission('rooms:manage')
  async reorderRoomTypes(
    @CurrentHotel() hotel: Hotel,
    @Body(new ZodPipe(reorder, 'order')) body: z.infer<typeof reorder>,
  ) {
    await this.setup.reorderRoomTypes(hotel, body.ids);
    return this.setup.view(hotel);
  }

  /**
   * Room photo upload: the raw JPEG or PNG is the body, its name in
   * `x-filename`. The file stays pending (and is cleaned up after a day)
   * until a room type lists it.
   */
  @Post('photos')
  @RequirePermission('rooms:manage')
  async uploadPhoto(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Req() request: Request,
  ) {
    const bytes = Buffer.isBuffer(request.body) ? request.body : undefined;
    const check = checkUpload(bytes, request.headers['content-type'], ['image']);
    if (!check.ok) throw new BadRequestException(check.error);
    const name = safeFileName(
      typeof request.headers['x-filename'] === 'string' ? request.headers['x-filename'] : undefined,
      check.file.extension,
    );
    const file = await this.files.createFile({
      hotelId: hotel.id,
      kind: check.file.kind,
      mimeType: check.file.mimeType,
      size: (bytes as Buffer).length,
      originalName: name,
      storageKey: '',
    });
    const storageKey = `${hotel.id}/${file.id}.${check.file.extension}`;
    try {
      await this.storage.put(storageKey, bytes as Buffer, check.file.mimeType);
      await this.files.setStorageKey(file.id, storageKey);
    } catch (error) {
      await this.files.deleteFile(file.id);
      throw error;
    }
    await this.record(hotel, actor, 'booking.photo.upload', 'stored_file', file.id, {
      size: file.size,
    });
    return { fileId: file.id, url: this.config.mediaUrl(file.id, name) };
  }

  // ── Rate plans ────────────────────────────────────────────────────────

  @Post('rate-plans')
  @RequirePermission('rates:manage')
  async createRatePlan(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(ratePlanCreate, 'rate plan')) body: z.infer<typeof ratePlanCreate>,
  ) {
    const plan = await this.setup.createRatePlan(hotel, body);
    await this.record(hotel, actor, 'booking.rate_plan.create', 'rate_plan', plan.id, {
      name: plan.name,
      roomTypeId: plan.roomTypeId,
      basePrice: plan.basePrice,
    });
    return this.setup.view(hotel);
  }

  @Patch('rate-plans/:id')
  @RequirePermission('rates:manage')
  async updateRatePlan(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') ratePlanId: string,
    @Body(new ZodPipe(ratePlanPatch, 'rate plan')) body: z.infer<typeof ratePlanPatch>,
  ) {
    await this.setup.updateRatePlan(hotel, ratePlanId, body);
    await this.record(hotel, actor, 'booking.rate_plan.update', 'rate_plan', ratePlanId, {
      fields: Object.keys(body),
    });
    return this.setup.view(hotel);
  }

  @Delete('rate-plans/:id')
  @RequirePermission('rates:manage')
  async deleteRatePlan(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') ratePlanId: string,
  ) {
    const result = await this.setup.deleteRatePlan(hotel, ratePlanId);
    await this.record(hotel, actor, 'booking.rate_plan.delete', 'rate_plan', ratePlanId, result);
    return this.setup.view(hotel);
  }

  // ── Calendar ──────────────────────────────────────────────────────────

  @Get('calendar')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('hotel:read')
  calendar(
    @CurrentHotel() hotel: Hotel,
    @Query(new ZodPipe(calendarQuery, 'dates')) query: z.infer<typeof calendarQuery>,
  ) {
    return this.setup.calendarView(hotel, query.from, query.to);
  }

  @Patch('calendar/rates')
  @RequirePermission('rates:manage')
  async editRates(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(rateEdit, 'price change')) body: z.infer<typeof rateEdit>,
  ) {
    const result = await this.setup.editRates(hotel, body);
    const { ratePlanIds, ...rest } = body;
    await this.record(hotel, actor, 'booking.calendar.rates', 'hotel', hotel.id, {
      ...rest,
      ratePlanIds,
      nights: result.nights,
    });
    return result;
  }

  @Patch('calendar/inventory')
  @RequirePermission('rooms:manage')
  async editInventory(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(inventoryEdit, 'availability change')) body: z.infer<typeof inventoryEdit>,
  ) {
    const result = await this.setup.editInventory(hotel, body);
    await this.record(hotel, actor, 'booking.calendar.inventory', 'room_type', body.roomTypeId, {
      ...body,
      updated: result.updated,
      skipped: result.skipped.length,
    });
    return result;
  }

  // ── Booking settings ──────────────────────────────────────────────────

  @Patch('policy')
  @RequirePermission('rooms:manage')
  async updatePolicy(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(policyPatch, 'booking settings')) body: z.infer<typeof policyPatch>,
  ) {
    const adminFields = ADMIN_ONLY_POLICY_FIELDS.filter((field) => body[field] !== undefined);
    if (adminFields.length && !actor.platformAdmin) {
      throw new ForbiddenException('Only Mehmaan can change these settings.');
    }
    const policy = await this.setup.updatePolicy(hotel, body);
    await this.record(hotel, actor, 'booking.policy.update', 'hotel', hotel.id, {
      fields: Object.keys(body),
    });
    return policy;
  }

  private async record(
    hotel: Hotel,
    actor: Actor,
    action: string,
    targetType: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action,
      targetType,
      targetId,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }
}
