import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Hotel, StoredFile } from '../../generated/prisma-mongo';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import { ModelService, type ChatImage } from '../../llm/model.service';
import { completeStructured } from '../../llm/structured';
import { AiUsageRepository } from '../../prisma/mongo/repositories/ai-usage.repository';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import {
  checkedDetails,
  photoAnswerSchema,
  photoPrompt,
  type PhotoAnswer,
  noMatch,
  type PhotoDetails,
} from './photo-details';
import { ProductsService } from './products.service';

/** Each one is a paid call. */
export const PHOTO_FILLS_PER_DAY = 100;

const BUSY = 'The photo reader did not answer. Try again, or type the details.';

/** "Fill from photo" in the product form. Saves nothing. */
@Injectable()
export class PhotoDetailsService {
  private readonly logger = new Logger(PhotoDetailsService.name);

  constructor(
    private readonly products: ProductsService,
    private readonly files: ContentRepository,
    private readonly usage: AiUsageRepository,
    private readonly model: ModelService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  /**
   * `typeId`: the owner already picked the type, so it is not guessed.
   * `loaded`: photo bytes the caller already has (an Instagram import), so
   * they are not downloaded from storage again.
   */
  async read(
    shop: Pick<Hotel, 'id'>,
    photoIds: string[],
    typeId: string | null,
    loaded?: ReadonlyMap<string, ChatImage>,
  ): Promise<PhotoDetails> {
    const all = await this.products.types(shop.id);
    const types = all.filter((type) => (typeId ? type.id === typeId : type.enabled));
    if (!types.length) throw new BadRequestException('Pick a product type from the list.');
    const images = await this.images(shop.id, photoIds, loaded);

    if ((await this.usage.add(shop.id, indianDay(new Date()))) > PHOTO_FILLS_PER_DAY) {
      throw new HttpException(
        `You have used "Fill from photo" ${PHOTO_FILLS_PER_DAY} times today. Please type the details, or try again tomorrow.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let answer: PhotoAnswer;
    try {
      const result = await completeStructured({
        model: this.model,
        system: photoPrompt(types),
        messages: [
          {
            role: 'user',
            content: `${images.length} photo${images.length === 1 ? '' : 's'} of one product.`,
            images,
          },
        ],
        schema: photoAnswerSchema,
        maxTokens: 600,
        temperature: 0,
        // Type, name, colour and look don't need full size; low detail is much faster.
        imageDetail: 'low',
      });
      answer = result.value;
    } catch (error) {
      this.logger.warn(`Photo details failed: ${(error as Error).message}`);
      throw new ServiceUnavailableException(BUSY);
    }
    const details = checkedDetails(typeId ? { ...answer, type: typeId } : answer, types, photoIds);
    if (!details) {
      throw new UnprocessableEntityException(noMatch(answer, typeId ? types[0].label : null));
    }
    return details;
  }

  private async images(
    shopId: string,
    ids: string[],
    loaded?: ReadonlyMap<string, ChatImage>,
  ): Promise<ChatImage[]> {
    const missing = ids.filter((id) => !loaded?.has(id));
    const files = new Map(
      (missing.length ? await this.files.listFiles(shopId, missing) : []).map(
        (file) => [file.id, file] as const,
      ),
    );
    return Promise.all(ids.map(async (id) => loaded?.get(id) ?? (await this.image(files.get(id)))));
  }

  private async image(file: StoredFile | undefined): Promise<ChatImage> {
    const stream = file?.kind === 'image' ? await this.storage.stream(file.storageKey) : null;
    if (!file || !stream) throw new BadRequestException('A photo is missing. Upload it again.');
    const parts: Buffer[] = [];
    for await (const part of stream) parts.push(Buffer.from(part as Uint8Array));
    return { mimeType: file.mimeType, bytes: Buffer.concat(parts) };
  }
}

/** "2026-12-17", whatever time zone the server is in. */
export const indianDay = (at: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at);
