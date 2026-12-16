import { Controller, Get, Inject, NotFoundException, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../auth/decorators';
import { ContentRepository } from '../prisma/mongo/repositories/content.repository';
import { FILE_STORAGE, type FileStorage } from './storage/file-storage';

const FILE_ID = /^[a-f0-9]{32}$/;

/**
 * Public catalogue files: card photos and menu PDFs. Guests' browsers and
 * Meta's servers fetch these without a session, so the only key is the
 * unguessable 128-bit file id. Pending uploads are served too, so the editor
 * can show a photo before the item is saved; unused ones are cleaned up.
 */
@Controller('media')
export class MediaController {
  constructor(
    private readonly repo: ContentRepository,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Get(':fileId/:name')
  @Public()
  async serve(@Param('fileId') fileId: string, @Res() response: Response): Promise<void> {
    if (!FILE_ID.test(fileId)) throw new NotFoundException();
    const file = await this.repo.findFile(fileId);
    if (!file?.storageKey) throw new NotFoundException();
    const stream = await this.storage.stream(file.storageKey);
    if (!stream) throw new NotFoundException();

    response.set({
      'Content-Type': file.mimeType,
      'Content-Length': String(file.size),
      // File ids never change content, so caches may keep them.
      'Cache-Control': 'public, max-age=604800, immutable',
      'Content-Disposition': `inline; filename="${file.originalName}"`,
      'X-Content-Type-Options': 'nosniff',
    });
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  }
}
