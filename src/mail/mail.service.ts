import {
  callHandOffEmailSchema,
  renderCallHandOffEmail,
  type CallHandOffEmailData,
} from './call-email';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import type { EmailOutbox, Hotel, Inquiry } from '../generated/prisma-mongo';
import { ConfigService } from '../config/config.service';
import { EmailOutboxRepository } from '../prisma/mongo/repositories/outbox.repository';
import { renderInquiryEmail, inquiryEmailSchema, type InquiryEmailData } from './inquiry-email';
import { orderEmailSchema, renderOrderEmail, type OrderEmailData } from './order-email';
import {
  realtyLeadEmailSchema,
  renderRealtyLeadEmail,
  type RealtyLeadEmailData,
} from './realty-lead-email';
import {
  postFailedEmailSchema,
  renderPostFailedEmail,
  type PostFailedEmailData,
} from './post-email';

/**
 * Front-desk email, queued through `email_outbox`.
 *
 * Insert-then-send: a crash between the inquiry and the message still leaves a
 * due row, and the unique idempotency key means a retried turn cannot notify
 * the same hotel twice for the same enquiry. Sending is a separate poll so a
 * slow or misconfigured SMTP server never delays a guest's reply.
 */
@Injectable()
export class MailService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MailService.name);
  private readonly transports = new Map<string, Transporter>();
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    private readonly config: ConfigService,
    private readonly outbox: EmailOutboxRepository,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.isSmtpConfigured) {
      this.logger.warn('SMTP is not configured — enquiry emails will stay queued.');
      return;
    }
    this.timer = setInterval(() => {
      void this.drain();
    }, 10_000);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const transport of this.transports.values()) transport.close();
    this.transports.clear();
  }

  /**
   * Queues a notification for the hotel's enquiry inbox.
   *
   * Returns null when the hotel has no email address, or when the enquiry is
   * already queued: both are normal, and neither should fail a turn.
   */
  async notifyInquiry(input: {
    hotel: Hotel;
    inquiry: Inquiry;
    channel: string;
    guestUsername?: string | null;
    notes?: string | null;
  }): Promise<EmailOutbox | null> {
    const to = [input.hotel.contact?.email?.trim()].filter((value): value is string =>
      Boolean(value),
    );
    if (!to.length) {
      this.logger.warn(`Hotel ${input.hotel.slug} has no contact email; enquiry not emailed.`);
      return null;
    }

    const data: InquiryEmailData = {
      hotelName: input.hotel.name,
      guest: {
        name: input.inquiry.guest?.name ?? null,
        phone: input.inquiry.guest?.phone ?? null,
        username: input.guestUsername ?? null,
        email: input.inquiry.guest?.email ?? null,
      },
      stay: {
        checkIn: input.inquiry.stay.checkIn ?? null,
        checkOut: input.inquiry.stay.checkOut ?? null,
        adults: input.inquiry.stay.adults ?? null,
        children: input.inquiry.stay.children ?? null,
        rooms: input.inquiry.stay.rooms ?? null,
      },
      roomName: input.inquiry.room?.name ?? null,
      channel: input.channel,
      inboxUrl: `${this.config.webBaseUrl.replace(/\/+$/, '')}/inquiries`,
      notes: input.notes ?? input.inquiry.notes ?? null,
    };

    const rendered = renderInquiryEmail(data);

    return this.outbox.enqueue({
      hotelId: input.hotel.id,
      to,
      subject: rendered.subject,
      templateId: 'inquiry-ready',
      payload: data,
      idempotencyKey: `inquiry-ready:${input.inquiry.id}`,
    });
  }

  /** Tells the shop about an order request, once per order and kind. Null without a shop email. */
  async notifyOrder(input: {
    hotel: Hotel;
    orderId: string;
    data: Omit<OrderEmailData, 'shopName' | 'ordersUrl'>;
  }): Promise<EmailOutbox | null> {
    const to = [input.hotel.contact?.email?.trim()].filter((value): value is string =>
      Boolean(value),
    );
    if (!to.length) {
      this.logger.warn(`Shop ${input.hotel.slug} has no contact email; order not emailed.`);
      return null;
    }
    const data: OrderEmailData = {
      ...input.data,
      shopName: input.hotel.name,
      ordersUrl: `${this.config.webBaseUrl.replace(/\/+$/, '')}/orders`,
    };
    return this.outbox.enqueue({
      hotelId: input.hotel.id,
      to,
      subject: renderOrderEmail(data).subject,
      templateId: `order-${data.kind}`,
      payload: data,
      idempotencyKey: `order-${data.kind}:${input.orderId}`,
    });
  }

  /** Tells the shop a post to Instagram could not be made, once per post failure. */
  async notifyPostFailed(input: {
    hotel: Hotel;
    /** The post id and its attempt count, so a retried post that fails again is told again. */
    key: string;
    data: Omit<PostFailedEmailData, 'shopName' | 'postsUrl'>;
  }): Promise<EmailOutbox | null> {
    const to = [input.hotel.contact?.email?.trim()].filter((value): value is string =>
      Boolean(value),
    );
    if (!to.length) {
      this.logger.warn(`Shop ${input.hotel.slug} has no contact email; failed post not emailed.`);
      return null;
    }
    const data: PostFailedEmailData = {
      ...input.data,
      shopName: input.hotel.name,
      postsUrl: `${this.config.webBaseUrl.replace(/\/+$/, '')}/posts?tab=failed`,
    };
    return this.outbox.enqueue({
      hotelId: input.hotel.id,
      to,
      subject: renderPostFailedEmail(data).subject,
      templateId: 'instagram-post-failed',
      payload: data,
      idempotencyKey: `instagram-post-failed:${input.key}`,
    });
  }

  /** A caller needs the owner (the voice agent handed the call over). */
  async notifyCallHandOff(input: {
    hotel: Hotel;
    /** The call id, so one call is emailed once. */
    key: string;
    data: Omit<CallHandOffEmailData, 'shopName' | 'inboxUrl'>;
    conversationId: string | null;
  }): Promise<EmailOutbox | null> {
    const to = [input.hotel.contact?.email?.trim()].filter((value): value is string =>
      Boolean(value),
    );
    if (!to.length) {
      this.logger.warn(`Shop ${input.hotel.slug} has no contact email; call hand-off not emailed.`);
      return null;
    }
    const base = this.config.webBaseUrl.replace(/\/+$/, '');
    const data: CallHandOffEmailData = {
      ...input.data,
      shopName: input.hotel.name,
      inboxUrl: input.conversationId ? `${base}/inbox/${input.conversationId}` : `${base}/inbox`,
    };
    return this.outbox.enqueue({
      hotelId: input.hotel.id,
      to,
      subject: renderCallHandOffEmail(data).subject,
      templateId: 'voice-call-handoff',
      payload: data,
      idempotencyKey: `voice-call-handoff:${input.key}`,
    });
  }

  /**
   * A real-estate lead qualified, or asked to be called back. The key makes
   * each event one email: `realty-lead:<lead>` once, a callback once per ask.
   */
  async notifyRealtyLead(input: {
    hotel: Hotel;
    key: string;
    data: Omit<RealtyLeadEmailData, 'businessName' | 'leadsUrl' | 'chatUrl'>;
    conversationId: string | null;
  }): Promise<EmailOutbox | null> {
    const to = [input.hotel.contact?.email?.trim()].filter((value): value is string =>
      Boolean(value),
    );
    if (!to.length) {
      this.logger.warn(`Business ${input.hotel.slug} has no contact email; lead not emailed.`);
      return null;
    }
    const base = this.config.realtyWebUrl.replace(/\/+$/, '');
    const data: RealtyLeadEmailData = {
      ...input.data,
      businessName: input.hotel.name,
      leadsUrl: `${base}/leads`,
      chatUrl: input.conversationId ? `${base}/inbox/${input.conversationId}` : null,
    };
    return this.outbox.enqueue({
      hotelId: input.hotel.id,
      to,
      subject: renderRealtyLeadEmail(data).subject,
      templateId: `realty-${data.kind}`,
      payload: data,
      idempotencyKey: input.key,
    });
  }

  /** Sends due rows. Exposed so an eval or an ops script can drive it directly. */
  async drain(): Promise<void> {
    if (this.busy || !this.config.isSmtpConfigured) return;
    this.busy = true;

    try {
      const due = await this.outbox.listDue(10);
      for (const email of due) {
        // One unusable row must not wedge the batch: a poison email would
        // otherwise stay due and be retried ahead of every later message.
        try {
          await this.send(email);
        } catch (error) {
          this.logger.error(
            `Email ${email.id} could not be processed: ${(error as Error).message}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(`Email poll failed: ${(error as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async send(email: EmailOutbox): Promise<void> {
    const isOrder = email.templateId.startsWith('order-');
    const isPost = email.templateId === 'instagram-post-failed';
    const isCall = email.templateId === 'voice-call-handoff';
    const isRealty = email.templateId.startsWith('realty-');
    const parsed = isRealty
      ? realtyLeadEmailSchema.safeParse(email.payload)
      : isOrder
        ? orderEmailSchema.safeParse(email.payload)
        : isPost
          ? postFailedEmailSchema.safeParse(email.payload)
          : isCall
            ? callHandOffEmailSchema.safeParse(email.payload)
            : inquiryEmailSchema.safeParse(email.payload);
    if (!parsed.success) {
      await this.outbox.markFailed({
        id: email.id,
        error: `invalid_payload: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
        attempts: 5,
        nextAttemptAt: new Date(),
      });
      this.logger.error(`Email ${email.id} has an unusable payload and was dropped.`);
      return;
    }

    try {
      const rendered = isRealty
        ? renderRealtyLeadEmail(parsed.data as RealtyLeadEmailData)
        : isOrder
          ? renderOrderEmail(parsed.data as OrderEmailData)
          : isPost
            ? renderPostFailedEmail(parsed.data as PostFailedEmailData)
            : isCall
              ? renderCallHandOffEmail(parsed.data as CallHandOffEmailData)
              : email.templateId === 'inquiry-ready'
                ? renderInquiryEmail(parsed.data as InquiryEmailData)
                : { subject: email.subject, text: '', html: '' };

      await this.transport().sendMail({
        from: this.config.smtp.from,
        to: email.to.join(', '),
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      });
      await this.outbox.markSent(email.id);
      this.logger.log(`Sent ${email.templateId} email ${email.id} to ${email.to.join(', ')}`);
    } catch (error) {
      const attempts = email.attempts + 1;
      await this.outbox.markFailed({
        id: email.id,
        error: (error as Error).message,
        attempts,
        nextAttemptAt: new Date(Date.now() + backoffFor(attempts)),
      });
      this.logger.warn(
        `Email ${email.id} failed (attempt ${attempts}/5): ${(error as Error).message}`,
      );
    }
  }

  /** One transport per host/port/user; connections are pooled by nodemailer. */
  private transport(): Transporter {
    const smtp = this.config.smtp;
    const key = `${smtp.host}:${smtp.port}:${smtp.user}`;
    let transport = this.transports.get(key);
    if (!transport) {
      transport = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: { user: smtp.user, pass: smtp.pass },
      });
      this.transports.set(key, transport);
    }
    return transport;
  }
}

const BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000];

function backoffFor(attempts: number): number {
  return BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
}
