import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { Public } from '../auth/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import {
  chatBodySchema,
  chatBookingBodySchema,
  type ChatBody,
  type ChatBookingBody,
} from './reply.schema';
import { ReplyService } from './reply.service';

/**
 * Public guest chat. No session: the guest is identified by the sessionId the
 * client keeps, and the hotel by the slug. Rate limited per address.
 */
@Controller('api/hotels/:slug/chat')
export class ChatController {
  constructor(private readonly replies: ReplyService) {}

  @Post()
  @Public()
  @UseGuards(ChatRateLimitGuard)
  chat(@Param('slug') slug: string, @Body(new ZodPipe(chatBodySchema, 'body')) body: ChatBody) {
    return this.replies.handle({ hotelSlug: slug, ...body });
  }

  /** The booking form filled in inside the widget; answered like a chat message. */
  @Post('booking')
  @Public()
  @UseGuards(ChatRateLimitGuard)
  booking(
    @Param('slug') slug: string,
    @Body(new ZodPipe(chatBookingBodySchema, 'booking form')) body: ChatBookingBody,
  ) {
    return this.replies.handle({ hotelSlug: slug, message: '', ...body });
  }
}
