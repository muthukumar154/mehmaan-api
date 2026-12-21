import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { Hotel } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ConfigService } from '../config/config.service';
import { ContentRepository } from '../prisma/mongo/repositories/content.repository';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { welcomeOptions } from '../channels/welcome';
import { industryOf } from '../hotels/industry';
import { ContentService } from './content.service';
import { checkUpload, safeFileName } from './files';
import { FILE_STORAGE, type FileStorage } from './storage/file-storage';

/**
 * The welcome message's one photo, MP4 video or PDF, managed by the hotel
 * owner from Settings. Upload sends the raw file as the body (name in
 * `x-filename`) and replaces any earlier file; the old one is swept later by
 * the unused-file cleanup.
 */
@Controller('api/hotels/:slug/welcome-media')
@HotelScoped()
export class WelcomeMediaController {
  constructor(
    private readonly repo: ContentRepository,
    private readonly hotels: HotelRepository,
    private readonly audit: AuditLogRepository,
    private readonly config: ConfigService,
    private readonly content: ContentService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Get()
  @RequirePermission('hotel:read')
  async current(@CurrentHotel() hotel: Hotel) {
    const options = welcomeOptions(
      await this.content.welcomeCategories(hotel.id),
      industryOf(hotel),
    );
    return {
      media: this.view(hotel.persona.welcomeMedia ?? null),
      // The welcome's buttons, for the settings preview.
      buttons: options.map((option) => option.title),
    };
  }

  @Post()
  @RequirePermission('hotel:manage')
  async upload(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Req() request: Request,
  ) {
    const bytes = Buffer.isBuffer(request.body) ? request.body : undefined;
    const check = checkUpload(bytes, request.headers['content-type'], ['image', 'video', 'pdf']);
    if (!check.ok) throw new BadRequestException(check.error);

    const name = safeFileName(
      typeof request.headers['x-filename'] === 'string' ? request.headers['x-filename'] : undefined,
      check.file.extension,
    );
    const file = await this.repo.createFile({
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
      await this.repo.setStorageKey(file.id, storageKey);
    } catch (error) {
      await this.repo.deleteFile(file.id);
      throw error;
    }
    await this.repo.markLinked([file.id]);

    const media = { fileId: file.id, kind: check.file.kind, name };
    await this.hotels.update(hotel.id, { persona: { ...hotel.persona, welcomeMedia: media } });
    await this.record(hotel, actor, 'hotel.welcome_media.upload', file.id, {
      kind: file.kind,
      size: file.size,
    });
    return { media: this.view(media) };
  }

  @Delete()
  @HttpCode(200)
  @RequirePermission('hotel:manage')
  async remove(@CurrentHotel() hotel: Hotel, @CurrentActor() actor: Actor) {
    const previous = hotel.persona.welcomeMedia;
    if (previous) {
      await this.hotels.update(hotel.id, { persona: { ...hotel.persona, welcomeMedia: null } });
      await this.record(hotel, actor, 'hotel.welcome_media.remove', previous.fileId, {
        kind: previous.kind,
      });
    }
    return { media: null };
  }

  private view(media: { fileId: string; kind: string; name: string } | null) {
    return media
      ? { kind: media.kind, name: media.name, url: this.config.mediaUrl(media.fileId, media.name) }
      : null;
  }

  private async record(
    hotel: Hotel,
    actor: Actor,
    action: string,
    targetId: string,
    metadata: Record<string, string | number>,
  ): Promise<void> {
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action,
      targetType: 'stored_file',
      targetId,
      metadata,
    });
  }
}
