import { Injectable } from '@nestjs/common';
import type { ProductImageVector } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

export type StoredImageVector = Pick<ProductImageVector, 'id' | 'model' | 'vector'>;

/** Product photos as vectors, for finding a customer's photo. `id` is the file id. */
@Injectable()
export class ProductImageVectorRepository {
  private readonly client = mongoClient;

  forShop(hotelId: string): Promise<StoredImageVector[]> {
    return this.client.productImageVector.findMany({
      where: { hotelId },
      select: { id: true, model: true, vector: true },
    });
  }

  /** Without the vectors: enough to tell which photos are done. */
  models(hotelId: string): Promise<Array<Pick<ProductImageVector, 'id' | 'model'>>> {
    return this.client.productImageVector.findMany({
      where: { hotelId },
      select: { id: true, model: true },
    });
  }

  async save(hotelId: string, rows: StoredImageVector[]): Promise<void> {
    await Promise.all(
      rows.map(({ id, model, vector }) =>
        this.client.productImageVector.upsert({
          where: { id },
          create: { id, hotelId, model, vector },
          update: { model, vector },
        }),
      ),
    );
  }

  async remove(hotelId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.client.productImageVector.deleteMany({ where: { hotelId, id: { in: ids } } });
  }
}
