import 'reflect-metadata';
import { OutboxJobRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import { WebhookEventRepository } from '../../../src/prisma/mongo/repositories/ops.repository';
import { assertEqual } from '../assert';

/**
 * A webhook recorded but never queued (the process died in between) must go
 * through when Meta redelivers it; a processed one stays a duplicate.
 */
export const webhookRedeliveryCase = {
  name: 'webhook-redelivery',
  async run() {
    const events = new WebhookEventRepository();
    const jobs = new OutboxJobRepository();
    const eventId = `wamid.eval.redelivery.${Date.now()}`;

    const first = await events.recordOnce({ provider: 'whatsapp', eventId });
    assertEqual(first.queue, true, 'a new event is queued');

    // Crash before enqueue: Meta redelivers, the event is still "received".
    const redelivered = await events.recordOnce({ provider: 'whatsapp', eventId });
    assertEqual(redelivered.created, false, 'the redelivery is not a new event');
    assertEqual(redelivered.queue, true, 'an event that never reached the queue is queued');

    // Queued twice (a redelivery racing the first attempt): still one job.
    const job = {
      type: 'eval.redelivery',
      payload: {},
      idempotencyKey: `eval.redelivery:${eventId}`,
    };
    const a = await jobs.enqueue(job);
    const b = await jobs.enqueue(job);
    assertEqual(a.id, b.id, 'enqueueing twice keeps one job');

    await events.markProcessedByEventId('whatsapp', eventId);
    const late = await events.recordOnce({ provider: 'whatsapp', eventId });
    assertEqual(late.queue, false, 'a processed event stays a duplicate');

    await jobs.complete(a.id);
  },
};
