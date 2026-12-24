import { Injectable, type BeforeApplicationShutdown } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { ReplaySubject } from 'rxjs';

/**
 * What changed, never the data itself: clients refetch through the normal,
 * permission-checked endpoints, so an event can't leak anything.
 */
export type RealtimeEventType =
  | 'message.created'
  | 'message.updated'
  | 'conversation.updated'
  /** A booking request was made or decided; conversationId may be empty. */
  | 'reservation.updated'
  /** A shop order was sent or decided; conversationId may be empty. */
  | 'order.updated';

export interface RealtimeEvent {
  type: RealtimeEventType;
  hotelId: string;
  conversationId: string;
  at: string;
}

/**
 * In-process pub/sub for the staff inbox's live updates.
 *
 * Works because the API runs as one instance with the job worker in-process,
 * so every write happens in the process that holds the SSE connections. Running
 * several instances would need a shared channel (Mongo change streams or
 * Redis) in place of this emitter.
 */
@Injectable()
export class RealtimeService implements BeforeApplicationShutdown {
  private readonly emitter = new EventEmitter().setMaxListeners(0);
  private readonly stopping = new ReplaySubject<void>(1);
  /** Ends every stream: the server cannot close while one is open. */
  readonly stopped = this.stopping.asObservable();

  beforeApplicationShutdown(): void {
    this.stopping.next();
  }

  publish(event: Omit<RealtimeEvent, 'at'>): void {
    const full: RealtimeEvent = { ...event, at: new Date().toISOString() };
    this.emitter.emit(channel(event.hotelId), full);
  }

  /** Returns the unsubscribe function. */
  subscribe(hotelId: string, listener: (event: RealtimeEvent) => void): () => void {
    this.emitter.on(channel(hotelId), listener);
    return () => this.emitter.off(channel(hotelId), listener);
  }

  listenerCount(hotelId: string): number {
    return this.emitter.listenerCount(channel(hotelId));
  }
}

function channel(hotelId: string): string {
  return `hotel:${hotelId}`;
}
