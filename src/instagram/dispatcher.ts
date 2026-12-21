import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ChannelAdapterRegistry } from '../channels/adapter.registry';
import { ChannelInboundService } from '../channels/inbound.service';
import { sendJobSchema } from '../channels/jobs';
import { ChannelSendService } from '../channels/send.service';
import { JobDispatcherRegistry } from '../jobs/dispatcher.registry';
import { parseJob } from '../whatsapp/dispatcher';
import { InstagramChannelAdapter } from './adapter';
import { CommentReplyService } from '../retail/instagram/comment-reply.service';
import {
  INSTAGRAM_COMMENT_JOB,
  INSTAGRAM_COMMENT_PUBLIC_JOB,
  instagramCommentJobSchema,
  instagramCommentPublicJobSchema,
  INSTAGRAM_INBOUND_JOB,
  INSTAGRAM_SEND_JOB,
  instagramInboundJobSchema,
  instagramToInboundTurn,
} from './jobs';

/** Registers the Instagram adapter and job types with the shared pipeline. */
@Injectable()
export class InstagramJobDispatcher implements OnModuleInit {
  private readonly logger = new Logger(InstagramJobDispatcher.name);

  constructor(
    private readonly registry: JobDispatcherRegistry,
    private readonly adapters: ChannelAdapterRegistry,
    private readonly adapter: InstagramChannelAdapter,
    private readonly inbound: ChannelInboundService,
    private readonly send: ChannelSendService,
    private readonly comments: CommentReplyService,
  ) {}

  onModuleInit(): void {
    this.adapters.register(this.adapter);

    this.registry.register(INSTAGRAM_INBOUND_JOB, (payload) =>
      this.inbound.handle(
        instagramToInboundTurn(parseJob(instagramInboundJobSchema, payload, INSTAGRAM_INBOUND_JOB)),
      ),
    );

    this.registry.register(INSTAGRAM_SEND_JOB, (payload) =>
      this.send.handle(parseJob(sendJobSchema, payload, INSTAGRAM_SEND_JOB)),
    );

    this.registry.register(INSTAGRAM_COMMENT_JOB, async (payload) => {
      const comment = parseJob(instagramCommentJobSchema, payload, INSTAGRAM_COMMENT_JOB);
      const outcome = await this.comments.handle(comment);
      this.logger.log(`Comment ${comment.commentId}: ${outcome}`);
    });

    this.registry.register(INSTAGRAM_COMMENT_PUBLIC_JOB, (payload) =>
      this.comments.replyInPublic(
        parseJob(instagramCommentPublicJobSchema, payload, INSTAGRAM_COMMENT_PUBLIC_JOB),
      ),
    );

    this.logger.log('Instagram job handlers registered');
  }
}
