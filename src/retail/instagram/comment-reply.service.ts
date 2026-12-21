import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Hotel } from '../../generated/prisma-mongo';
import { HotelSecretService } from '../../hotels/hotel-secret.service';
import { industryOf } from '../../hotels/industry';
import { PermanentJobError } from '../../jobs/errors';
import {
  INSTAGRAM_COMMENT_PUBLIC_JOB,
  type InstagramCommentJobPayload,
} from '../../instagram/jobs';
import {
  INSTAGRAM_TRANSPORT,
  InstagramApiError,
  type InstagramTransport,
} from '../../instagram/transport';
import { normalizeQuestion } from '../../common/text.util';
import { ConversationRepository } from '../../prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { InstagramPostRepository } from '../../prisma/mongo/repositories/instagram-post.repository';
import { MessageRepository } from '../../prisma/mongo/repositories/message.repository';
import { KnowledgeGapRepository } from '../../prisma/mongo/repositories/ops.repository';
import { OutboxJobRepository } from '../../prisma/mongo/repositories/outbox.repository';
import { RealtimeService } from '../../realtime/realtime.service';
import { ProductsService } from '../products/products.service';
import { EMPTY_STATE } from '../retail-turn.service';
import { commentAsks, commentReply, PRIVATE_REPLY_DAYS } from './comments';

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * A question under a shop's post is answered by private DM, then a short
 * public "Sent you a DM". The comment and the DM become an ordinary chat, so
 * when the customer answers, the assistant already knows the product.
 */
@Injectable()
export class CommentReplyService {
  private readonly logger = new Logger(CommentReplyService.name);

  constructor(
    private readonly hotels: HotelRepository,
    private readonly posts: InstagramPostRepository,
    private readonly products: ProductsService,
    private readonly secrets: HotelSecretService,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly gaps: KnowledgeGapRepository,
    private readonly jobs: OutboxJobRepository,
    @Inject(INSTAGRAM_TRANSPORT) private readonly transport: InstagramTransport,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  /** Returns what was done, for logs and tests. */
  async handle(comment: InstagramCommentJobPayload): Promise<string> {
    const shop = await this.hotels.findById(comment.hotelId);
    if (!shop || shop.status !== 'active' || industryOf(shop) !== 'retail') return 'not_a_shop';
    if (Date.now() - new Date(comment.receivedAt).getTime() > PRIVATE_REPLY_DAYS * DAY_MS) {
      return 'too_old';
    }
    const asked = commentAsks(comment.text);
    if (!asked) return 'not_a_question';
    const key = `comment:${comment.commentId}`;
    if (await this.messages.findByProviderMessageId(key)) return 'already_answered';

    const link = await this.posts.find(shop.id, comment.mediaId);
    const product = link
      ? ((await this.products.visible(shop.id)).find((item) => item.id === link.productId) ?? null)
      : null;
    if (!product) {
      await (link
        ? this.tellOwner(
            shop,
            comment,
            'its product is hidden',
            'Open the product and turn on “Show to customers”.',
          )
        : this.tellOwner(shop, comment, 'it is not linked'));
      return 'told_owner';
    }

    const accountId = shop.channel.instagramAccountId;
    const credentials = await this.secrets.instagram(shop.id);
    if (!accountId || !credentials || !this.transport.privateReply) {
      throw new PermanentJobError('instagram_not_connected');
    }
    const reply = commentReply(product, comment.text, asked, shop.name);
    const call = { accountId, token: credentials.token, to: comment.commentId };
    let sent: { messageId: string | null; recipientId: string | null };
    try {
      sent = await this.transport.privateReply(call, reply.text);
    } catch (error) {
      // Already answered, past the week, or the permission is missing: a
      // retry would send nothing.
      if (error instanceof InstagramApiError && error.permanent) {
        this.logger.warn(`Private reply to comment ${comment.commentId}: ${error.message}`);
        await this.tellOwner(
          shop,
          comment,
          'Instagram refused the private reply',
          'Answer it on Instagram.',
        );
        return 'refused';
      }
      throw error;
    }

    if (sent.recipientId) {
      await this.record(shop, comment, product.id, reply.text, reply.lang, sent);
    }
    await this.jobs.enqueue({
      type: INSTAGRAM_COMMENT_PUBLIC_JOB,
      payload: { hotelId: shop.id, commentId: comment.commentId, text: reply.publicText },
      idempotencyKey: `${INSTAGRAM_COMMENT_PUBLIC_JOB}:${comment.commentId}`,
    });
    return 'answered';
  }

  async replyInPublic(input: { hotelId: string; commentId: string; text: string }): Promise<void> {
    const shop = await this.hotels.findById(input.hotelId);
    const accountId = shop?.channel.instagramAccountId;
    const credentials = shop ? await this.secrets.instagram(shop.id) : null;
    if (!accountId || !credentials || !this.transport.replyToComment) {
      throw new PermanentJobError('instagram_not_connected');
    }
    try {
      await this.transport.replyToComment(
        { accountId, token: credentials.token, to: input.commentId },
        input.text,
      );
    } catch (error) {
      if (error instanceof InstagramApiError && error.permanent) {
        throw new PermanentJobError('comment_reply_refused', error.message);
      }
      throw error;
    }
  }

  /** The comment and the DM, as the start of a chat with the customer. */
  private async record(
    shop: Hotel,
    comment: InstagramCommentJobPayload,
    productId: string,
    text: string,
    language: string,
    sent: { messageId: string | null; recipientId: string | null },
  ): Promise<void> {
    const conversation = await this.conversations.ensure({
      hotelId: shop.id,
      channel: 'instagram',
      channelUserId: sent.recipientId as string,
      contact: {
        phone: null,
        name: null,
        username: comment.username,
        locale: shop.persona.defaultLocale,
      },
    });
    const commentedAt = new Date(comment.receivedAt);
    const inbound = {
      id: newId(),
      direction: 'inbound' as const,
      role: 'guest' as const,
      type: 'text',
      text: comment.text,
      mediaId: null,
      createdAt: commentedAt,
    };
    await this.messages.create({
      ...inbound,
      hotelId: shop.id,
      conversationId: conversation.id,
      providerMessageId: `comment:${comment.commentId}`,
      payload: { rawType: 'comment', postId: comment.mediaId, commentId: comment.commentId },
    });
    await this.conversations.appendTurn(conversation.id, inbound);

    const outbound = {
      id: newId(),
      direction: 'outbound' as const,
      role: 'agent' as const,
      type: 'text',
      text,
      createdAt: new Date(),
    };
    await this.messages.create({
      ...outbound,
      hotelId: shop.id,
      conversationId: conversation.id,
      providerMessageId: sent.messageId,
      providerMessageIds: sent.messageId ? [sent.messageId] : [],
      payload: {
        intent: 'rates',
        confidence: 1,
        needsHuman: false,
        provider: 'none',
        model: 'retail-rules',
        language,
        source: 'instagram_comment',
        commentId: comment.commentId,
      },
    });
    await this.conversations.appendTurn(conversation.id, outbound);
    // "XL?" in the DM afterwards is about this product.
    await this.conversations.setRetailState(conversation.id, {
      ...(conversation.retail ?? EMPTY_STATE),
      productId,
      productAt: new Date(),
      askedProductAt: null,
      search: null,
      searchAt: null,
    });
    this.realtime?.publish({
      type: 'message.created',
      hotelId: shop.id,
      conversationId: conversation.id,
    });
  }

  /** No chat exists yet, so the owner sees it with Shop info's open questions. */
  private async tellOwner(
    shop: Hotel,
    comment: InstagramCommentJobPayload,
    why: string,
    whatToDo = 'Link the post from Products → Import from Instagram.',
  ): Promise<void> {
    const who = comment.username ? `@${comment.username}` : 'A customer';
    const question = `${who} commented "${comment.text.slice(0, 200)}" on an Instagram post, but ${why} (post ${comment.mediaId}). ${whatToDo}`;
    const normalized = normalizeQuestion(`instagram comment ${comment.mediaId} ${why}`);
    try {
      await this.gaps.record({
        hotelId: shop.id,
        question,
        normalized,
        hash: createHash('sha256').update(normalized).digest('hex'),
        conversationId: null,
      });
    } catch (error) {
      this.logger.warn(`Comment note for the owner failed: ${(error as Error).message}`);
    }
  }
}

const newId = () => randomUUID().replace(/-/g, '');
