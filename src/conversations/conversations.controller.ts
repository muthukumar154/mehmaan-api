import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Optional,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Conversation, Hotel, Message } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel, CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/request-context';
import { ForIndustry, HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { MemberRepository } from '../prisma/mongo/repositories/organization.repository';
import { isChannelName } from '../channels/channel.types';
import { ChannelOutboundService } from '../channels/outbound.service';
import { StaffCorrectionService } from '../conversation/staff-correction.service';
import { RealtimeService } from '../realtime/realtime.service';
import { traceIdentity } from '../observability/trace-identity';
import { LangfuseLinksService } from '../observability/langfuse-links.service';

/**
 * Staff inbox: list, inspect, reply and hand a conversation back to the bot.
 *
 * Replying pauses the bot and moves the conversation to `waiting_human`;
 * resolving clears both. Sends go through the same outbox as the bot, so they
 * inherit the 24h-window check and the retry policy.
 */

const replySchema = z.object({
  text: z.string().trim().min(1).max(1_000),
  // Optional so a retry of the same send does not post twice.
  clientMessageId: z.string().trim().min(1).max(100).optional(),
});

const listQuerySchema = z.object({
  status: z.string().trim().min(1).optional(),
  // A user id, or the keywords `me` and `unassigned`.
  assignedTo: z.string().trim().min(1).optional(),
  q: z.string().trim().min(1).max(120).optional(),
  take: z.coerce.number().int().min(1).max(100).optional(),
  skip: z.coerce.number().int().min(0).optional(),
});

const messagesQuerySchema = z.object({
  // A message id: return messages older than it.
  before: z.string().trim().min(1).max(64).optional(),
  take: z.coerce.number().int().min(1).max(100).optional(),
});

const assignSchema = z.object({
  // `me` is resolved to the caller; null releases the conversation.
  userId: z.string().trim().min(1).nullable(),
});

@Controller('api/hotels/:slug/conversations')
export class ConversationsController {
  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly members: MemberRepository,
    private readonly outbound: ChannelOutboundService,
    private readonly audit: AuditLogRepository,
    @Optional() private readonly realtime?: RealtimeService,
    @Optional() private readonly corrections?: StaffCorrectionService,
    @Optional() private readonly langfuse?: LangfuseLinksService,
  ) {}

  @Get()
  @RequirePermission('conversation:read')
  @HotelScoped()
  async list(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Query() query: Record<string, unknown>,
  ) {
    const parsed = listQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);

    const assignedTo =
      parsed.data.assignedTo === 'me'
        ? actor.userId
        : parsed.data.assignedTo === 'unassigned'
          ? null
          : parsed.data.assignedTo;

    const { conversations, total } = await this.conversations.listForHotel(hotel.id, {
      status: parsed.data.status,
      assignedTo,
      q: parsed.data.q,
      take: parsed.data.take,
      skip: parsed.data.skip,
    });

    return { conversations: conversations.map(toSummary), total };
  }

  @Get(':id')
  @RequirePermission('conversation:read')
  @HotelScoped()
  async detail(
    @CurrentHotel() hotel: Hotel,
    @Param('id') id: string,
    @CurrentActor() actor?: Actor,
  ) {
    const conversation = await this.findConversation(hotel, id);
    const [messages, trace] = await Promise.all([
      this.messages.listByConversation(conversation.id, { take: 100 }),
      this.traceLink(hotel, conversation, actor),
    ]);

    return {
      conversation: {
        ...toSummary(conversation),
        context: conversation.context,
        facts: conversation.facts,
        handoff: conversation.handoff,
        // Stored newest-first for paging; the UI reads a conversation in order.
        messages: [...messages].reverse().map(toMessage),
        // Platform admins only: owners and staff have no Langfuse account.
        ...(trace ? { trace } : {}),
      },
    };
  }

  /** Where this chat's turns are in Langfuse, for platform admins. */
  private async traceLink(
    hotel: Hotel,
    conversation: Conversation,
    actor: Actor | undefined,
  ): Promise<{ sessionId: string; url: string | null } | null> {
    if (!actor?.platformAdmin) return null;
    const { sessionId } = traceIdentity(hotel, conversation);
    return { sessionId, url: (await this.langfuse?.sessionUrl(sessionId)) ?? null };
  }

  /** Older messages for infinite scroll; oldest first, like the detail view. */
  @Get(':id/messages')
  @RequirePermission('conversation:read')
  @HotelScoped()
  async messagesPage(
    @CurrentHotel() hotel: Hotel,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ) {
    const parsed = messagesQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid query.');
    }
    const conversation = await this.findConversation(hotel, id);
    const take = parsed.data.take ?? 50;

    let before: Date | undefined;
    if (parsed.data.before) {
      const anchor = await this.messages.findById(parsed.data.before);
      if (!anchor || anchor.conversationId !== conversation.id) {
        throw new NotFoundException('Message not found.');
      }
      before = anchor.createdAt;
    }

    // One extra row tells the client whether to keep paging.
    const page = await this.messages.listByConversation(conversation.id, {
      take: take + 1,
      before,
    });
    return {
      messages: page.slice(0, take).reverse().map(toMessage),
      hasMore: page.length > take,
    };
  }

  @Post(':id/assign')
  @RequirePermission('conversation:reply')
  @HotelScoped()
  async assign(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = assignSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'A userId is required.');
    }

    const conversation = await this.findConversation(hotel, id);
    const requested = parsed.data.userId === 'me' ? actor.userId : parsed.data.userId;

    if (requested) {
      const members = await this.members.listByOrg(hotel.organizationId);
      if (!members.some((member) => member.userId === requested)) {
        throw new BadRequestException({
          code: 'not_a_member',
          message: 'That user is not a member of this hotel.',
        });
      }
    }

    const assignment = await this.conversations.assign(conversation.id, requested);

    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'conversation.assign',
      targetType: 'conversation',
      targetId: conversation.id,
      metadata: { assignedTo: assignment.assignedTo },
    });
    this.changed(hotel, conversation.id);

    return assignment;
  }

  @Post(':id/reply')
  @RequirePermission('conversation:reply')
  @HotelScoped()
  async reply(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = replySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'A reply is required.');
    }

    const conversation = await this.findConversation(hotel, id);
    const channel = conversation.channel;
    if (!isChannelName(channel)) {
      throw new BadRequestException(
        'Only WhatsApp and Instagram conversations can be answered here.',
      );
    }
    if (conversation.status === 'opted_out') {
      throw new ConflictException({
        code: 'opted_out',
        message: 'The guest asked not to be contacted.',
      });
    }

    // Staff cannot bypass Meta's 24-hour rule any more than the bot can.
    const windowEndsAt = conversation.serviceWindowEndsAt;
    if (!windowEndsAt || windowEndsAt.getTime() <= Date.now()) {
      throw new ConflictException({
        code: 'window_closed',
        message: 'The 24-hour reply window has closed. Ask the guest to message again.',
        windowEndsAt: windowEndsAt?.toISOString() ?? null,
      });
    }

    const { messageId, created } = await this.outbound.queue({
      hotelId: hotel.id,
      conversationId: conversation.id,
      channel,
      text: parsed.data.text,
      role: 'staff',
      clientMessageId: parsed.data.clientMessageId,
    });

    // A staff reply takes over the conversation: the bot stays silent until it
    // is resolved, so guest and staff never talk over each other.
    await this.conversations.setBotPaused(conversation.id, true);
    await this.conversations.setHandoff(conversation.id, { reason: 'staff_reply' });
    await this.conversations.assign(conversation.id, actor.userId);
    if (conversation.ownerAttention) await this.conversations.clearOwnerAttention(conversation.id);
    this.changed(hotel, conversation.id);

    if (created) {
      // Never throws, and staff do not wait for it.
      void this.corrections?.record(conversation, messageId, parsed.data.text);
      await this.audit.record({
        hotelId: hotel.id,
        actorUserId: actor.userId,
        action: 'conversation.reply',
        targetType: 'conversation',
        targetId: conversation.id,
        metadata: { messageId },
      });
    }

    return { queued: true, messageId, duplicate: !created };
  }

  @Post(':id/resolve')
  @RequirePermission('conversation:reply')
  @HotelScoped()
  async resolve(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Param('id') id: string,
  ) {
    const conversation = await this.findConversation(hotel, id);
    // An opted-out guest stays opted out; there is no session to end.
    if (conversation.status === 'opted_out') {
      throw new ConflictException({ code: 'opted_out', message: 'This guest opted out.' });
    }
    if (conversation.status === 'resolved') return { resolved: true };

    const resolvedAt = new Date();
    await this.conversations.resolve(conversation.id, resolvedAt);
    // A divider in the staff thread; never sent, never part of the bot's memory.
    await this.messages.create({
      hotelId: hotel.id,
      conversationId: conversation.id,
      direction: 'internal',
      role: 'system',
      type: 'resolved',
      text: 'Chat resolved',
      payload: { resolvedBy: actor.userId, name: user?.name ?? null },
      createdAt: resolvedAt,
    });

    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'conversation.resolve',
      targetType: 'conversation',
      targetId: conversation.id,
    });
    this.changed(hotel, conversation.id);

    return { resolved: true };
  }

  /** Turns a shop's assistant back on without closing the chat. */
  @Post(':id/resume')
  @RequirePermission('conversation:reply')
  @HotelScoped()
  @ForIndustry('retail')
  async resume(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    const conversation = await this.findConversation(hotel, id);
    if (conversation.status === 'opted_out') {
      throw new ConflictException({
        code: 'opted_out',
        message: 'The customer asked not to be contacted.',
      });
    }
    await this.conversations.resumeBot(conversation.id);
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'conversation.resume',
      targetType: 'conversation',
      targetId: conversation.id,
    });
    this.changed(hotel, conversation.id);
    return { resumed: true };
  }

  private changed(hotel: Hotel, conversationId: string): void {
    this.realtime?.publish({ type: 'conversation.updated', hotelId: hotel.id, conversationId });
  }

  private async findConversation(hotel: Hotel, id: string): Promise<Conversation> {
    const conversation = await this.conversations.findById(id);
    // Cross-hotel ids must look like they do not exist, not like a permission
    // problem: a 403 would confirm that another hotel's conversation exists.
    if (!conversation || conversation.hotelId !== hotel.id) {
      throw new NotFoundException('Conversation not found.');
    }
    return conversation;
  }
}

function toSummary(conversation: Conversation) {
  return {
    id: conversation.id,
    channel: conversation.channel,
    channelUserId: conversation.channelUserId,
    contact: conversation.contact,
    status: conversation.status,
    botPaused: conversation.botPaused,
    handoff: conversation.handoff,
    ownerAttention: conversation.ownerAttention,
    assignedTo: conversation.assignedTo,
    assignedAt: conversation.assignedAt,
    leadId: conversation.leadId,
    messageCount: conversation.messageCount,
    lastMessageAt: conversation.lastMessageAt,
    lastMessageText: conversation.lastMessageText,
    lastMessageRole: conversation.lastMessageRole,
    lastInboundAt: conversation.lastInboundAt,
    serviceWindowEndsAt: conversation.serviceWindowEndsAt,
    createdAt: conversation.createdAt,
  };
}

function toMessage(message: Message) {
  return {
    id: message.id,
    direction: message.direction,
    role: message.role,
    type: message.type,
    text: message.text,
    mediaId: message.mediaId,
    payload: message.payload,
    createdAt: message.createdAt,
  };
}
