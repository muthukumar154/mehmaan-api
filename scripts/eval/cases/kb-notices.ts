import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '../../../src/config/config.service';
import type { Hotel } from '../../../src/generated/prisma-mongo';
import type { Actor } from '../../../src/auth/policy';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeController, MAX_OPEN_NOTICES } from '../../../src/knowledge/knowledge.controller';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { noticeState, parseNoticeDate } from '../../../src/knowledge/notice-dates';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import type {
  AuditLogRepository,
  KnowledgeGapRepository,
} from '../../../src/prisma/mongo/repositories/ops.repository';
import { assert, assertEqual } from '../assert';
import { kbSchemaMissing } from '../kb-schema';

/**
 * Hotel notices: dates in the hotel's timezone (including a DST change), the
 * live/scheduled/ended states, and the controller's rules against the real
 * database (limit of three, end before start, end now, delete).
 */

const iso = (date: Date | null | undefined) => (date ? date.toISOString() : String(date));

async function rejects(promise: Promise<unknown>, pattern: RegExp, label: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof BadRequestException, `${label}: BadRequest`);
    assert(pattern.test((error as Error).message), `${label}: ${(error as Error).message}`);
    return;
  }
  throw new Error(`${label}: expected a rejection`);
}

export const kbNoticesCase = {
  name: 'kb-notices',
  async run(): Promise<void> {
    // ── Dates ──────────────────────────────────────────────────────────
    assertEqual(
      iso(parseNoticeDate('2026-12-05', 'Asia/Kolkata', 'end')),
      '2026-12-05T18:29:59.999Z',
      'date-only end is the end of that day in IST',
    );
    assertEqual(
      iso(parseNoticeDate('2026-12-05', 'Asia/Kolkata', 'start')),
      '2026-12-04T18:30:00.000Z',
      'date-only start is midnight in IST',
    );
    assertEqual(
      iso(parseNoticeDate('2026-03-08', 'America/New_York', 'start')),
      '2026-03-08T05:00:00.000Z',
      'DST day starts in EST',
    );
    assertEqual(
      iso(parseNoticeDate('2026-03-08', 'America/New_York', 'end')),
      '2026-03-09T03:59:59.999Z',
      'DST day ends in EDT',
    );
    assertEqual(
      iso(parseNoticeDate('2026-12-05T10:00:00Z', 'Asia/Kolkata', 'end')),
      '2026-12-05T10:00:00.000Z',
      'timestamps are taken as given',
    );
    assertEqual(parseNoticeDate('', 'Asia/Kolkata', 'end'), null, 'empty is open-ended');
    assertEqual(parseNoticeDate('soon', 'Asia/Kolkata', 'end'), undefined, 'garbage is invalid');
    assertEqual(parseNoticeDate('2026-02-30', 'Asia/Kolkata', 'end'), undefined, 'no 30 Feb');

    // ── States ─────────────────────────────────────────────────────────
    const now = new Date('2026-12-10T12:00:00Z');
    const day = 24 * 60 * 60 * 1000;
    const at = (offset: number) => new Date(now.getTime() + offset);
    assertEqual(
      noticeState({ active: true, effectiveFrom: null, effectiveTo: null }, now),
      'live',
      'live',
    );
    assertEqual(
      noticeState({ active: true, effectiveFrom: at(day), effectiveTo: null }, now),
      'scheduled',
      'scheduled',
    );
    assertEqual(
      noticeState({ active: true, effectiveFrom: null, effectiveTo: at(-1) }, now),
      'ended',
      'ended',
    );
    assertEqual(
      noticeState({ active: false, effectiveFrom: null, effectiveTo: null }, now),
      'off',
      'off',
    );

    // ── Controller rules against the database ──────────────────────────
    const missing = await kbSchemaMissing();
    if (missing) {
      console.log(`  database part skipped: ${missing}`);
      return;
    }

    process.env.EMBEDDING_PROVIDER = 'fake';
    const hotelId = `kb-eval-notice-${Date.now()}`;
    const config = new ConfigService();
    const repo = new KnowledgeRepository();
    const embeddings = new EmbeddingsService(config);
    const audits: string[] = [];
    const controller = new KnowledgeController(
      repo,
      new IngestionService(repo, embeddings),
      new RetrievalService(repo, embeddings),
      {} as KnowledgeGapRepository,
      {
        record: (entry: { action: string }) => Promise.resolve(audits.push(entry.action)),
      } as unknown as AuditLogRepository,
    );
    const hotel = { id: hotelId, slug: hotelId, timezone: 'Asia/Kolkata' } as Hotel;
    const actor = { userId: 'eval-user' } as Actor;
    const future = new Date(Date.now() + 30 * day).toISOString().slice(0, 10);
    const later = new Date(Date.now() + 60 * day).toISOString().slice(0, 10);

    try {
      await rejects(
        controller.createNotice(hotel, actor, {
          title: 'Pool closed',
          body: 'The pool is closed.',
          effectiveFrom: later,
          effectiveTo: future,
        }),
        /ends before it starts/,
        'end before start',
      );
      await rejects(
        controller.createNotice(hotel, actor, {
          title: 'Pool closed',
          body: 'The pool is closed.',
          effectiveTo: '2020-01-01',
        }),
        /past/,
        'end in the past',
      );

      const pool = await controller.createNotice(hotel, actor, {
        title: 'Pool closed',
        body: 'The rooftop pool is closed for repairs.',
        effectiveTo: future,
      });
      assertEqual(pool.notice.state, 'live', 'notice live');
      assert(
        pool.notice.effectiveTo && iso(pool.notice.effectiveTo).endsWith('18:29:59.999Z'),
        'stored end is the end of the day in IST',
      );
      const diwali = await controller.createNotice(hotel, actor, {
        title: 'Diwali dinner',
        body: 'A special Diwali buffet is served on the terrace.',
        effectiveFrom: future,
        effectiveTo: later,
      });
      assertEqual(diwali.notice.state, 'scheduled', 'notice scheduled');
      await controller.createNotice(hotel, actor, {
        title: 'Lift service',
        body: 'Lift B is under maintenance; please use lift A.',
      });

      await rejects(
        controller.createNotice(hotel, actor, { title: 'Fourth', body: 'One too many notices.' }),
        new RegExp(`${MAX_OPEN_NOTICES} live or scheduled`),
        'a fourth open notice',
      );

      // Ending one frees a place; reopening it while full is refused.
      const ended = await controller.endNotice(hotel, actor, pool.notice.id);
      assertEqual(ended.notice.state, 'ended', 'ended now');
      const endedDiwali = await controller.endNotice(hotel, actor, diwali.notice.id);
      assert(
        endedDiwali.notice.effectiveFrom &&
          endedDiwali.notice.effectiveTo &&
          endedDiwali.notice.effectiveFrom <= endedDiwali.notice.effectiveTo,
        'ending a scheduled notice keeps start before end',
      );
      await controller.createNotice(hotel, actor, {
        title: 'Spa offer',
        body: '20% off massages.',
      });
      await controller.createNotice(hotel, actor, {
        title: 'Parking',
        body: 'Valet only tonight.',
      });
      await rejects(
        controller.updateNotice(hotel, actor, pool.notice.id, { effectiveTo: later }),
        /live or scheduled/,
        'reopening an ended notice while full',
      );

      const edited = await controller.updateNotice(hotel, actor, pool.notice.id, {
        body: 'The rooftop pool reopens on Monday.',
      });
      assertEqual(edited.notice.state, 'ended', 'editing text keeps it ended');
      assert(edited.notice.body.includes('Monday'), 'text edited');

      const active = await repo.listActiveOverrides(hotelId);
      assert(active.length <= MAX_OPEN_NOTICES, 'retrieval sees at most three notices');
      assert(
        !active.some((notice) => notice.id === pool.notice.id),
        'ended notice not in retrieval',
      );

      await controller.deleteNotice(hotel, actor, pool.notice.id);
      assertEqual(await repo.findOverride(hotelId, pool.notice.id), null, 'deleted');
      assert(audits.includes('kb.notice.create') && audits.includes('kb.notice.delete'), 'audited');
    } finally {
      await repo.deleteHotelData(hotelId);
    }
  },
};
