import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
// Brings Express's request augmentation into the ts-node program; without it
// the controller's decorators fail type-checking outside `tsc`.
import '../../../src/auth/request-context';
import { ConversationsController } from '../../../src/conversations/conversations.controller';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import {
  MemberRepository,
  OrganizationRepository,
} from '../../../src/prisma/mongo/repositories/organization.repository';
import { OutboxJobRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import { AuditLogRepository } from '../../../src/prisma/mongo/repositories/ops.repository';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { RealtimeService, type RealtimeEvent } from '../../../src/realtime/realtime.service';
import { assert, assertEqual } from '../assert';

/**
 * Staff inbox: assignment, filters, search and previews.
 *
 * The inbox is the only place a human can take over, so these are workflow
 * guarantees rather than cosmetics: an unassigned queue must be findable, a
 * guest must be findable by name or number, and resolving must release both
 * the pause and the assignment.
 */

const HOTEL_DEFAULTS = {
  timezone: 'Asia/Kolkata',
  persona: {
    agentName: 'Asha',
    tone: 'warm and concise',
    greeting: null,
    signOff: null,
    welcomeImageUrl: null,
    defaultLocale: 'en',
    locales: ['en', 'hi'],
    useEmoji: false,
  },
  provider: { type: 'none', defaultRoomId: null, showPrices: false },
  channel: {
    whatsappEnabled: true,
    whatsappDisplayName: 'Asha',
    whatsappPhoneNumberId: 'pnid-inbox-eval',
  },
  address: {
    line1: null,
    line2: null,
    city: 'Pune',
    state: null,
    pincode: null,
    country: 'India',
    mapsUrl: null,
    latitude: null,
    longitude: null,
  },
  contact: { phone: null, whatsapp: null, email: null, website: null },
};

export const staffInboxCase = {
  name: 'staff-inbox',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  skipped: MONGODB_URL is not set');
      return;
    }

    const hotels = new HotelRepository();
    const organizations = new OrganizationRepository();
    const members = new MemberRepository();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const audit = new AuditLogRepository();
    const outbound = new ChannelOutboundService(messages, conversations, new OutboxJobRepository());

    const realtime = new RealtimeService();
    const controller = new ConversationsController(
      conversations,
      messages,
      members,
      outbound,
      audit,
      realtime,
    );

    const stamp = Date.now();
    const slug = `inbox-eval-${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Inbox Eval Org',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Inbox Eval Hotel',
      ...HOTEL_DEFAULTS,
    });

    const ownerId = `eval-owner-${stamp}`;
    const staffId = `eval-staff-${stamp}`;
    const createdMemberIds: string[] = [];

    for (const [userId, role] of [
      [ownerId, 'owner'],
      [staffId, 'staff'],
    ] as const) {
      const member = await members.create({
        id: randomUUID().replace(/-/g, ''),
        organizationId: organization.id,
        userId,
        role,
      });
      createdMemberIds.push(member.id);
    }

    const owner = {
      userId: ownerId,
      platformAdmin: false,
      memberships: [{ hotelId: hotel.id, role: 'owner' as const }],
    };

    const seed = async (input: {
      waId: string;
      name: string;
      text: string;
      minutesAgo: number;
    }) => {
      const conversation = await conversations.ensure({
        hotelId: hotel.id,
        channel: 'whatsapp',
        channelUserId: input.waId,
        contact: { phone: input.waId, name: input.name, locale: 'en' },
      });

      const messageId = randomUUID().replace(/-/g, '');
      const createdAt = new Date(Date.now() - input.minutesAgo * 60_000);
      await messages.create({
        id: messageId,
        hotelId: hotel.id,
        conversationId: conversation.id,
        direction: 'inbound',
        role: 'guest',
        type: 'text',
        text: input.text,
        createdAt,
      });
      await conversations.appendTurn(conversation.id, {
        id: messageId,
        direction: 'inbound',
        role: 'guest',
        type: 'text',
        text: input.text,
        createdAt,
      });

      return conversation;
    };

    try {
      const asha = await seed({
        waId: '919800000001',
        name: 'Asha Verma',
        text: 'Do you have parking?',
        minutesAgo: 10,
      });
      const rohan = await seed({
        waId: '919800000002',
        name: 'Rohan Mehta',
        text: 'I need a late check-out.',
        minutesAgo: 20,
      });
      const priya = await seed({
        waId: '919876543210',
        name: 'Priya Nair',
        text: 'What is the wifi password?',
        minutesAgo: 30,
      });

      // Rohan already escalated: this is the queue the inbox exists for.
      await conversations.update(rohan.id, { status: 'waiting_human' });
      await conversations.setBotPaused(rohan.id, true);

      // ── Default order and previews ────────────────────────────────────
      let page = await controller.list(hotel, owner, {});
      assertEqual(page.total, 3, 'all conversations counted');
      assertEqual(page.conversations[0].id, asha.id, 'newest conversation first');
      assertEqual(page.conversations[2].id, priya.id, 'oldest conversation last');
      assertEqual(
        page.conversations[0].lastMessageText,
        'Do you have parking?',
        'preview is the last message',
      );
      assertEqual(page.conversations[0].lastMessageRole, 'guest', 'preview keeps the author');

      // ── Search by name and number ─────────────────────────────────────
      page = await controller.list(hotel, owner, { q: 'asha' });
      assertEqual(page.total, 1, 'lowercase name search');
      assertEqual(page.conversations[0].id, asha.id, 'name search finds the guest');

      page = await controller.list(hotel, owner, { q: 'MEHTA' });
      assertEqual(page.conversations[0].id, rohan.id, 'search is case-insensitive');

      page = await controller.list(hotel, owner, { q: '98765 43210' });
      assertEqual(page.total, 1, 'spaced number search');
      assertEqual(page.conversations[0].id, priya.id, 'digits ignore spaces');

      page = await controller.list(hotel, owner, { q: 'nobody' });
      assertEqual(page.total, 0, 'no match returns an empty page');
      assertEqual(page.conversations.length, 0, 'empty page has no rows');

      // ── Assignment ────────────────────────────────────────────────────
      const assignedToOwner = await controller.assign(hotel, owner, asha.id, { userId: 'me' });
      assertEqual(assignedToOwner.assignedTo, ownerId, '`me` resolves to the caller');
      assert(assignedToOwner.assignedAt, 'assignment timestamp recorded');

      const assignedToStaff = await controller.assign(hotel, owner, rohan.id, { userId: staffId });
      assertEqual(assignedToStaff.assignedTo, staffId, 'owner assigns a teammate');

      page = await controller.list(hotel, owner, { assignedTo: 'me' });
      assertEqual(page.total, 1, 'mine filter');
      assertEqual(page.conversations[0].id, asha.id, 'mine returns the assigned conversation');

      page = await controller.list(hotel, owner, { assignedTo: 'unassigned' });
      assertEqual(page.total, 1, 'unassigned filter');
      assertEqual(page.conversations[0].id, priya.id, 'unassigned excludes both assignees');

      page = await controller.list(hotel, owner, { assignedTo: staffId });
      assertEqual(page.conversations[0].id, rohan.id, 'filter by teammate id');

      page = await controller.list(hotel, owner, { status: 'active' });
      assertEqual(page.total, 2, 'status filter combines with assignment filters');

      // ── Assignment rejects outsiders and unknown ids ─────────────────
      let outsider: unknown;
      try {
        await controller.assign(hotel, owner, asha.id, { userId: 'ghost-user' });
      } catch (error) {
        outsider = error;
      }
      assert(outsider instanceof BadRequestException, 'non-member assignment is a 400');
      assertEqual(
        (outsider.getResponse() as { code?: string }).code,
        'not_a_member',
        '400 carries the not_a_member code',
      );

      let missing: unknown;
      try {
        await controller.assign(hotel, owner, randomUUID().replace(/-/g, ''), { userId: 'me' });
      } catch (error) {
        missing = error;
      }
      assert(missing instanceof NotFoundException, 'unknown conversation is a 404');

      // ── Detail exposes ownership ─────────────────────────────────────
      const detail = await controller.detail(hotel, rohan.id);
      assertEqual(detail.conversation.assignedTo, staffId, 'detail includes the assignee');
      assertEqual(detail.conversation.messages.length, 1, 'detail includes the messages');

      // ── Pagination keeps the filtered total ──────────────────────────
      page = await controller.list(hotel, owner, { take: 1, skip: 1 });
      assertEqual(page.total, 3, 'total ignores pagination');
      assertEqual(page.conversations.length, 1, 'one row per page');
      assertEqual(page.conversations[0].id, rohan.id, 'pagination walks the same order');

      // ── Resolve ends the session, releasing pause and ownership ──────
      const resolved = await controller.resolve(
        hotel,
        owner,
        { id: 'eval-user', email: 'staff@eval.local', name: 'Eval Staff' },
        rohan.id,
      );
      assertEqual(resolved.resolved, true, 'conversation resolved');
      const afterResolve = await conversations.findById(rohan.id);
      assertEqual(afterResolve?.status, 'resolved', 'conversation marked resolved');
      assert(afterResolve?.resolvedAt instanceof Date, 'resolve time recorded');
      assertEqual(afterResolve?.messages.length, 0, 'bot memory cleared for the next session');
      assertEqual(afterResolve?.botPaused, false, 'bot un-paused by resolve');
      assertEqual(afterResolve?.assignedTo, null, 'resolve clears the assignee');
      assertEqual(afterResolve?.assignedAt, null, 'resolve clears the assignment time');

      page = await controller.list(hotel, owner, { status: 'resolved' });
      assertEqual(page.conversations[0]?.id, rohan.id, 'resolved filter lists it');
      const divider = (await messages.listByConversation(rohan.id)).find(
        (message) => message.type === 'resolved',
      );
      assertEqual(divider?.role, 'system', 'a resolved divider is stored for staff');

      // The guest writes again: a new session starts.
      const reopened = await conversations.findById(rohan.id);
      await conversations.startSessionIfResolved(reopened!);
      const afterReturn = await conversations.findById(rohan.id);
      assertEqual(afterReturn?.status, 'active', 'next message starts a new session');
      assert(afterReturn?.sessionStartedAt instanceof Date, 'session start recorded');

      // ── Unassign is explicit ─────────────────────────────────────────
      const released = await controller.assign(hotel, owner, asha.id, { userId: null });
      assertEqual(released.assignedTo, null, 'null releases the conversation');
      page = await controller.list(hotel, owner, { assignedTo: 'me' });
      assertEqual(page.total, 0, 'released conversation leaves the mine queue');

      // ── Instagram handles are searchable, with or without @ ─────────
      const insta = await conversations.ensure({
        hotelId: hotel.id,
        channel: 'instagram',
        channelUserId: `5551${stamp}`,
        contact: { name: 'Kiran', username: 'kiran.travels', locale: 'en' },
      });
      page = await controller.list(hotel, owner, { q: '@kiran.trav' });
      assertEqual(page.conversations[0]?.id, insta.id, 'search finds an Instagram @handle');
      page = await controller.list(hotel, owner, { q: 'travels' });
      assertEqual(page.total, 1, 'handle search works without the @');

      // ── Message paging walks backwards, oldest first per page ───────
      for (let index = 1; index <= 3; index += 1) {
        await messages.create({
          id: randomUUID().replace(/-/g, ''),
          hotelId: hotel.id,
          conversationId: asha.id,
          direction: 'inbound',
          role: 'guest',
          type: 'text',
          text: `follow-up ${index}`,
          createdAt: new Date(Date.now() - (5 - index) * 60_000),
        });
      }
      const newest = await controller.messagesPage(hotel, asha.id, { take: '2' });
      assertEqual(
        newest.messages.map((message) => message.text).join('|'),
        'follow-up 2|follow-up 3',
        'first page is the newest messages, oldest first',
      );
      assertEqual(newest.hasMore, true, 'more messages exist');
      const older = await controller.messagesPage(hotel, asha.id, {
        take: '2',
        before: newest.messages[0].id,
      });
      assertEqual(
        older.messages.map((message) => message.text).join('|'),
        'Do you have parking?|follow-up 1',
        'before= returns the page above',
      );
      assertEqual(older.hasMore, false, 'paging ends at the first message');

      // ── Live events reach only this hotel's subscribers ─────────────
      const mine: RealtimeEvent[] = [];
      const others: RealtimeEvent[] = [];
      const stopMine = realtime.subscribe(hotel.id, (event) => mine.push(event));
      const stopOthers = realtime.subscribe('some-other-hotel', (event) => others.push(event));
      await controller.assign(hotel, owner, priya.id, { userId: 'me' });
      stopMine();
      stopOthers();
      assertEqual(mine.length, 1, 'assign publishes one event');
      assertEqual(mine[0]?.type, 'conversation.updated', 'event type');
      assertEqual(mine[0]?.conversationId, priya.id, 'event names the conversation');
      assertEqual(others.length, 0, 'other hotels receive nothing');
      assertEqual(realtime.listenerCount(hotel.id), 0, 'unsubscribe removes the listener');

      console.log('  assignment, filters, search, paging, previews and live events verified');
    } finally {
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.auditLog.deleteMany({ where: { hotelId: hotel.id } });
      for (const id of createdMemberIds) {
        await mongoClient.member.delete({ where: { id } }).catch(() => undefined);
      }
      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
    }
  },
};
