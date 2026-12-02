import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';

/**
 * Per-instance rate limit for the public chat route.
 *
 * A guest-facing endpoint with no session needs a cheap abuse brake. This is a
 * fixed window per client address; on the single-process pilot that is enough.
 * A multi-instance deployment must move the counter to Redis, or the limit can
 * be multiplied by the number of processes.
 */
export const CHAT_LIMIT_PER_WINDOW = 30;
export const CHAT_WINDOW_MS = 60_000;

@Injectable()
export class ChatRateLimitGuard implements CanActivate {
  private readonly hits = new Map<string, number[]>();

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const key = request.ip ?? 'unknown';
    const now = Date.now();
    const windowStart = now - CHAT_WINDOW_MS;

    const recent = (this.hits.get(key) ?? []).filter((timestamp) => timestamp > windowStart);

    if (recent.length >= CHAT_LIMIT_PER_WINDOW) {
      this.hits.set(key, recent);
      throw new HttpException(
        'Too many messages. Please wait a minute and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}
