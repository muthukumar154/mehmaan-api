import { BadRequestException, Body, Controller, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';
import type { Hotel } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ZodPipe } from '../common/zod.pipe';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { rateOptions } from './djubo.adapter';
import { HttpDjuboClient } from './djubo.client';

/**
 * "Test Djubo" for platform admins: one live availability call with the
 * hotel's saved token and codes, returning the parsed rooms or Djubo's own
 * error. Nothing about the guest is stored; the call is audit-logged.
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
const testSchema = z
  .object({
    checkIn: isoDate,
    checkOut: isoDate,
    adults: z.number().int().min(1).max(30),
    children: z.number().int().min(0).max(20).default(0),
    rooms: z.number().int().min(1).max(10).default(1),
  })
  .strict()
  .refine((input) => input.checkOut > input.checkIn, 'Check-out must be after check-in.');

const TIMEOUT_MS = 15_000;

@Controller('api/admin/hotels/:slug/booking/djubo')
@RequirePermission('platform:manage')
@HotelScoped()
@ForIndustry('hotel')
export class DjuboTestController {
  constructor(
    private readonly client: HttpDjuboClient,
    private readonly secrets: HotelSecretService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Post('test')
  @HttpCode(200)
  async test(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(testSchema, 'test')) body: z.infer<typeof testSchema>,
  ) {
    const credentials = await this.secrets.djubo(hotel.id);
    if (!credentials) {
      throw new BadRequestException(
        'Save the Djubo token, partner hotel code and TripAdvisor hotel id first.',
      );
    }
    if (!/^\d+$/.test(credentials.taHotelId)) {
      throw new BadRequestException('The TripAdvisor hotel id must be digits only.');
    }

    const started = Date.now();
    let result: {
      ok: boolean;
      status: number;
      errors: string[];
      rooms: Array<Record<string, unknown>>;
      rates: number;
    };
    try {
      const probe = await this.client.probe(
        credentials,
        { ...body, roomName: null },
        AbortSignal.timeout(TIMEOUT_MS),
      );
      const rooms = rateOptions(probe.rates).map((rate) => ({
        room: rate.roomName,
        ratePlan: rate.ratePlanName ?? rate.ratePlanId ?? null,
        nightlyRate: rate.nightlyRate,
        totalPrice: rate.totalPrice ?? null,
        currency: rate.currency,
        photos: rate.photos?.length ?? 0,
        photo: rate.photos?.[0] ?? null,
      }));
      result = {
        ok: rooms.length > 0,
        status: probe.status,
        errors: probe.errors,
        rooms,
        rates: probe.rates.length,
      };
    } catch (error) {
      result = { ok: false, status: 0, errors: [(error as Error).message], rooms: [], rates: 0 };
    }

    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'booking.djubo.test',
      targetType: 'hotel',
      targetId: hotel.id,
      metadata: { ok: result.ok, rooms: result.rooms.length, status: result.status },
    });
    return { ...result, ms: Date.now() - started };
  }
}
