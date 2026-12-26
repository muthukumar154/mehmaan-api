import { Body, Controller, Get, Header, Put } from '@nestjs/common';
import { z } from 'zod';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ZodPipe } from '../common/zod.pipe';
import type { Hotel } from '../generated/prisma-mongo';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { VoiceService } from './voice.service';

export const voiceSettingsSchema = z.object({ enabled: z.boolean() });

/** The shop's "answer WhatsApp calls with AI" switch, and today's free calls. */
@Controller('api/hotels/:slug/voice')
@HotelScoped()
@ForIndustry('retail')
export class VoiceController {
  constructor(
    private readonly voice: VoiceService,
    private readonly hotels: HotelRepository,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('hotel:read')
  status(@CurrentHotel() shop: Hotel) {
    return this.voice.status(shop);
  }

  @Put()
  @RequirePermission('hotel:manage')
  async save(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(voiceSettingsSchema, 'voice settings'))
    body: z.infer<typeof voiceSettingsSchema>,
  ) {
    const updated = await this.hotels.update(shop.id, {
      voiceSettings: { set: { enabled: body.enabled } },
    });
    await this.audit.record({
      hotelId: shop.id,
      actorUserId: actor.userId,
      action: 'voice.settings',
      targetType: 'hotel',
      targetId: shop.id,
      metadata: { enabled: body.enabled },
    });
    return this.voice.status(updated);
  }
}
