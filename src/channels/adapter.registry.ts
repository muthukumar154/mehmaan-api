import { Injectable } from '@nestjs/common';
import { PermanentJobError } from '../jobs/errors';
import type { ChannelAdapter } from './channel.types';

/**
 * Channel → adapter lookup. Channel modules register their adapter at startup,
 * so the shared pipeline never imports a channel module (no circular imports).
 */
@Injectable()
export class ChannelAdapterRegistry {
  private readonly adapters = new Map<string, ChannelAdapter>();

  register(adapter: ChannelAdapter): void {
    if (this.adapters.has(adapter.channel)) {
      throw new Error(`A channel adapter is already registered for "${adapter.channel}".`);
    }
    this.adapters.set(adapter.channel, adapter);
  }

  has(channel: string): boolean {
    return this.adapters.has(channel);
  }

  get(channel: string): ChannelAdapter {
    const adapter = this.adapters.get(channel);
    if (!adapter) {
      throw new PermanentJobError('channel_unavailable', `No adapter for channel "${channel}".`);
    }
    return adapter;
  }
}
