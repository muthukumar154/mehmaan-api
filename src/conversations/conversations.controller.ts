import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Conversation, Hotel, Message } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { WhatsAppOutboundService } from '../whatsapp/outbound.service';

/**
 * Staff inbox: list, inspect, reply and hand a conversation back to the bot.
 *
 * Replying pauses the bot and moves the conversation to `waiting_human`;
 * resolving clears both. Sends go through the same outbox as the bot, so they
 * inherit the 24h-window check and the retry policy.
 */

const replySchema = z.object({
  text: z.string().trim().min(1).max(1_000),
});

const listQuerySchema = z.object({
  status: z.string().trim().min(1).optional(),
  take: z.coerce.number().int().min(1).max(100).optional(),
  skip: z.coerce.number().int().min(0).optional(),
});

@Controller('api/hotels/:slug/conversations')
export class ConversationsController {
  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly outbound: WhatsAppOutboundService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  @RequirePermission('conversation:read')
  @HotelScoped()
  async list(@CurrentHotel() hotel: Hotel, @Query() query: Record<string, unknown>) {
    const parsed = listQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);

    const conversations = await this.conversations.listForHotel(hotel.id, parsed.data);
    return { conversations: conversations.map(toSummary) };
  }

  @Get(':id')
  @RequirePermission('conversation:read')
  @HotelScoped()
  async detail(@CurrentHotel() hotel: Hotel, @Param('id') id: string) {
    const conversation = await this.findConversation(hotel, id);
    const messages = await this.messages.listByConversation(conversation.id, { take: 100 });

    return {
      conversation: {
        ...toSummary(conversation),
        context: conversation.context,
        facts: conversation.facts,
        handoff: conversation.handoff,
        // Stored newest-first for paging; the UI reads a conversation in order.
        messages: [...messages].reverse().map(toMessage),
      },
    };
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
    if (conversation.channel !== 'whatsapp') {
      throw new BadRequestException('Only WhatsApp conversations can be answered here.');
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

    const messageId = await this.outbound.queue(hotel.id, conversation.id, parsed.data.text);

    // A staff reply takes over the conversation: the bot stays silent until it
    // is resolved, so guest and staff never talk over each other.
    await this.conversations.setBotPaused(conversation.id, true);
    await this.conversations.setHandoff(conversation.id, {
      reason: 'staff_reply',
      assignedTo: actor.userId,
    });

    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'conversation.reply',
      targetType: 'conversation',
      targetId: conversation.id,
      metadata: { messageId },
    });

    return { queued: true, messageId };
  }

  @Post(':id/resolve')
  @RequirePermission('conversation:reply')
  @HotelScoped()
  async resolve(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    const conversation = await this.findConversation(hotel, id);
    await this.conversations.clearHandoff(conversation.id);

    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'conversation.resolve',
      targetType: 'conversation',
      targetId: conversation.id,
    });

    return { resolved: true };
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
    leadId: conversation.leadId,
    messageCount: conversation.messageCount,
    lastMessageAt: conversation.lastMessageAt,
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
