import { Injectable, Logger } from '@nestjs/common';
import type { Conversation } from '../generated/prisma-mongo';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { score, tracingEnabled } from '../observability/tracing';

/** A staff message later than this is not an answer to the bot's reply. */
export const STAFF_CORRECTION_WINDOW_MS = 24 * 60 * 60 * 1000;

interface ThreadMessage {
  id: string;
  role: string;
  text?: string | null;
  payload?: unknown;
  createdAt: Date;
}

/**
 * The trace of the bot reply that a staff message corrects, or null.
 *
 * Same rule as the `staff_corrected` tag of the QA export: staff wrote within a
 * day of a bot reply that was not a handoff, before anyone else wrote. Only the
 * first staff message counts, so a longer staff chat scores once.
 * `thread` is newest first. Pure, for the tests.
 */
export function correctedTraceId(staffMessageId: string, thread: ThreadMessage[]): string | null {
  const at = thread.findIndex((message) => message.id === staffMessageId);
  if (at < 0) return null;
  const previous = thread
    .slice(at + 1)
    .find((message) => ['guest', 'agent', 'staff'].includes(message.role) && message.text?.trim());
  if (previous?.role !== 'agent') return null;
  const age = thread[at].createdAt.getTime() - previous.createdAt.getTime();
  if (age > STAFF_CORRECTION_WINDOW_MS) return null;

  const payload = (previous.payload ?? {}) as { traceId?: unknown; needsHuman?: unknown };
  if (payload.needsHuman === true) return null;
  return typeof payload.traceId === 'string' && payload.traceId ? payload.traceId : null;
}

/** Scores a bot reply in Langfuse when staff step in right after it. */
@Injectable()
export class StaffCorrectionService {
  private readonly logger = new Logger(StaffCorrectionService.name);

  constructor(private readonly messages: MessageRepository) {}

  /** Never throws: a quality signal must not fail a staff reply. */
  async record(
    conversation: Pick<Conversation, 'id' | 'contact'>,
    staffMessageId: string,
    text: string | null | undefined,
  ): Promise<void> {
    if (!tracingEnabled()) return;
    try {
      const thread = await this.messages.listByConversation(conversation.id, { take: 10 });
      score({
        traceId: correctedTraceId(staffMessageId, thread),
        name: 'staff_corrected',
        value: true,
        comment: text,
        names: [conversation.contact?.name, conversation.contact?.username],
      });
    } catch (error) {
      this.logger.warn(
        `Staff correction not scored for ${conversation.id}: ${(error as Error).message}`,
      );
    }
  }
}
