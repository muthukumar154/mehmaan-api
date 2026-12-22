import { Injectable } from '@nestjs/common';
import type { ProductVector } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

export type StoredVector = Pick<ProductVector, 'id' | 'model' | 'textHash' | 'vector'>;

/** Products as vectors, for search by meaning. */
@Injectable()
export class ProductVectorRepository {
  private readonly client = mongoClient;

  forShop(hotelId: string): Promise<StoredVector[]> {
    return this.client.productVector.findMany({
      where: { hotelId },
      select: { id: true, model: true, textHash: true, vector: true },
    });
  }

  /** Without the vectors: enough to tell which are up to date. */
  hashes(hotelId: string): Promise<Array<Pick<ProductVector, 'id' | 'model' | 'textHash'>>> {
    return this.client.productVector.findMany({
      where: { hotelId },
      select: { id: true, model: true, textHash: true },
    });
  }

  async save(hotelId: string, rows: StoredVector[]): Promise<void> {
    for (const { id, model, textHash, vector } of rows) {
      await this.client.productVector.upsert({
        where: { id },
        create: { id, hotelId, model, textHash, vector },
        update: { model, textHash, vector },
      });
    }
  }

  async remove(hotelId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.client.productVector.deleteMany({ where: { hotelId, id: { in: ids } } });
  }
}
