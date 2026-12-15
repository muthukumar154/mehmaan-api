import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { MetaAppService } from '../hotels/meta-app.service';
import { HotelSecretRepository } from '../prisma/mongo/repositories/hotel-secret.repository';
import { inspectInstagramToken, type InstagramTokenInfo } from './token-info';

const CHECK_EVERY_MS = 12 * 60 * 60 * 1_000;
const FIRST_CHECK_AFTER_MS = 60 * 1_000;
/** Warn once this many days or fewer remain on a token. */
export const EXPIRY_WARNING_MS = 10 * 24 * 60 * 60 * 1_000;

export interface ExpiryCheckResult {
  checked: number;
  warnings: number;
}

/**
 * Watches Instagram (Unified Login) token expiry.
 *
 * These tokens either never expire or have a fixed end date, and refreshing
 * them needs `business_management`, which we don't request. So this only asks
 * Meta for the expiry twice a day, stores it, and logs a warning when a token
 * is invalid or has ten days or less left: the hotel then reconnects with
 * `pnpm ig:set-secret`. The token itself is never written here.
 */
@Injectable()
export class InstagramTokenExpiryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(InstagramTokenExpiryService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly config: ConfigService,
    private readonly secrets: HotelSecretService,
    private readonly repository: HotelSecretRepository,
    private readonly metaApp: MetaAppService,
  ) {}

  onApplicationBootstrap(): void {
    const run = () =>
      void this.checkAll().catch((error: Error) => {
        this.logger.warn(`Instagram token expiry check failed: ${error.message}`);
      });
    this.timers = [setTimeout(run, FIRST_CHECK_AFTER_MS), setInterval(run, CHECK_EVERY_MS)];
    for (const timer of this.timers) timer.unref();
  }

  onModuleDestroy(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  async checkAll(
    inspect: (token: string, hotelId: string) => Promise<InstagramTokenInfo> = async (
      token,
      hotelId,
    ) => inspectInstagramToken(this.config, await this.metaApp.credentials(hotelId), token),
  ): Promise<ExpiryCheckResult> {
    const rows = await this.repository.listInstagram();
    const result: ExpiryCheckResult = { checked: 0, warnings: 0 };

    for (const row of rows) {
      const credentials = await this.secrets.instagram(row.hotelId);
      if (!credentials) continue;
      try {
        const info = await inspect(credentials.token, row.hotelId);
        result.checked += 1;
        await this.secrets.setInstagramExpiry(row.hotelId, {
          expiresAt: info.expiresAt,
          neverExpires: info.neverExpires,
        });
        const warning = expiryWarning(info);
        if (warning) {
          result.warnings += 1;
          this.logger.warn(
            `Instagram token for hotel ${row.hotelId} ${warning}; reconnect with pnpm ig:set-secret.`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `Instagram token check failed for hotel ${row.hotelId}: ${(error as Error).message}`,
        );
      }
    }
    return result;
  }
}

/** A human-readable problem with the token, or null when it is fine. */
export function expiryWarning(info: InstagramTokenInfo, now = Date.now()): string | null {
  if (!info.valid) return `is no longer valid (${info.error ?? 'no reason given'})`;
  if (info.neverExpires || !info.expiresAt) return null;
  const left = info.expiresAt.getTime() - now;
  if (left > EXPIRY_WARNING_MS) return null;
  const days = Math.max(0, Math.floor(left / (24 * 60 * 60 * 1_000)));
  return `expires ${info.expiresAt.toISOString()} (${days} day${days === 1 ? '' : 's'} left)`;
}
