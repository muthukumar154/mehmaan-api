import { Controller, type MessageEvent, Sse } from '@nestjs/common';
import { interval, map, merge, Observable, takeUntil } from 'rxjs';
import type { Hotel } from '../generated/prisma-mongo';
import { CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import { RealtimeService, type RealtimeEvent } from './realtime.service';

const HEARTBEAT_MS = 25_000;

/**
 * Server-Sent Events for the staff inbox: `GET /api/hotels/:slug/events`.
 *
 * Each event names what changed (`message.created`, `message.updated`,
 * `conversation.updated`) and the conversation id; the client refetches. A
 * `ping` every 25s keeps proxies from closing an idle stream.
 */
@Controller('api/hotels/:slug/events')
export class RealtimeController {
  constructor(private readonly realtime: RealtimeService) {}

  @Sse()
  @RequirePermission('conversation:read')
  @HotelScoped()
  stream(@CurrentHotel() hotel: Hotel): Observable<MessageEvent> {
    const events = new Observable<RealtimeEvent>((subscriber) =>
      this.realtime.subscribe(hotel.id, (event) => subscriber.next(event)),
    ).pipe(
      map((event): MessageEvent => ({
        type: event.type,
        data: { conversationId: event.conversationId, at: event.at },
      })),
    );
    const heartbeat = interval(HEARTBEAT_MS).pipe(
      map((): MessageEvent => ({ type: 'ping', data: { at: new Date().toISOString() } })),
    );
    // An open inbox would otherwise keep a stopping server waiting forever.
    return merge(events, heartbeat).pipe(takeUntil(this.realtime.stopped));
  }
}
