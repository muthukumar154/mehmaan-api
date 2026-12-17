import { Injectable } from '@nestjs/common';
import { mongoClient } from '../../mongo.client';
import { isDuplicate } from './product.repository';

@Injectable()
export class AiUsageRepository {
  private readonly client = mongoClient;

  /**
   * Counts one call and returns how many there are now. Counting before the
   * call keeps parallel requests under the limit too.
   */
  async add(businessId: string, day: string): Promise<number> {
    const id = `${businessId}:${day}`;
    const count = () =>
      this.client.aiUsage.update({ where: { id }, data: { count: { increment: 1 } } });
    try {
      return (await this.client.aiUsage.create({ data: { id, count: 1 } })).count;
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      return (await count()).count;
    }
  }
}
