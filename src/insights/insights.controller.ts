import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Hotel, Inquiry, KnowledgeGap, Lead } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { IngestionService } from '../knowledge/ingestion.service';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import {
  INQUIRY_STATUSES,
  InquiryRepository,
} from '../prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../prisma/mongo/repositories/lead.repository';
import {
  AuditLogRepository,
  KnowledgeGapRepository,
} from '../prisma/mongo/repositories/ops.repository';

export const LEAD_STATUSES = ['new', 'contacted', 'booked', 'lost'] as const;

const leadsQuerySchema = z.object({
  status: z.enum(LEAD_STATUSES).optional(),
  q: z.string().trim().max(100).optional(),
  take: z.coerce.number().int().min(1).max(200).optional(),
});

const leadPatchSchema = z.object({ status: z.enum(LEAD_STATUSES) });

const inquiriesQuerySchema = z.object({
  status: z.enum(INQUIRY_STATUSES).optional(),
  take: z.coerce.number().int().min(1).max(200).optional(),
});

/**
 * Staff move an enquiry after they have spoken to the guest. `collecting` and
 * `waiting_user` stay system-driven: setting them by hand would claim the guest
 * is mid-conversation when they are not.
 */
const inquiryPatchSchema = z.object({ status: z.enum(['quoted', 'won', 'lost']) });

const gapsQuerySchema = z.object({
  status: z.enum(['open', 'answered', 'dismissed']).optional(),
  take: z.coerce.number().int().min(1).max(200).optional(),
});

const gapAnswerSchema = z.object({
  answer: z.string().trim().min(5, 'Write a short answer.').max(5_000),
});

/**
 * The hotel's dashboard data: an overview, the leads the bot captured, and the
 * questions it could not answer (knowledge gaps), which staff can answer
 * straight into the knowledge base.
 */
@Controller('api/hotels/:slug')
export class InsightsController {
  private readonly logger = new Logger(InsightsController.name);

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly leads: LeadRepository,
    private readonly inquiries: InquiryRepository,
    private readonly gaps: KnowledgeGapRepository,
    private readonly hotels: HotelRepository,
    private readonly ingestion: IngestionService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get('overview')
  @RequirePermission('conversation:read')
  @HotelScoped()
  async overview(@CurrentHotel() hotel: Hotel) {
    const since = new Date(Date.now() - 24 * 3600_000);
    const [conversations, leadsByStatus, inquiriesByStatus, openGaps, recentGaps, recentLeads] =
      await Promise.all([
        this.conversations.overviewCounts(hotel.id, since),
        this.leads.countByStatus(hotel.id),
        this.inquiries.countByStatus(hotel.id),
        this.gaps.countOpen(hotel.id),
        this.gaps.listForHotel(hotel.id, { status: 'open', take: 5 }),
        this.leads.listForHotel(hotel.id, { take: 5 }),
      ]);

    return {
      conversations,
      leads: {
        total: Object.values(leadsByStatus).reduce((sum, count) => sum + count, 0),
        byStatus: leadsByStatus,
      },
      inquiries: {
        open:
          (inquiriesByStatus.collecting ?? 0) +
          (inquiriesByStatus.waiting_user ?? 0) +
          (inquiriesByStatus.quoted ?? 0),
        byStatus: inquiriesByStatus,
      },
      gaps: { open: openGaps },
      recentGaps: recentGaps.map(toGap),
      recentLeads: recentLeads.map(toLead),
      knowledge: { version: hotel.kbVersion, lastIngestedAt: hotel.lastIngestedAt },
    };
  }

  @Get('inquiries')
  @RequirePermission('inquiry:read')
  @HotelScoped()
  @ForIndustry('hotel')
  async listInquiries(@CurrentHotel() hotel: Hotel, @Query() query: Record<string, unknown>) {
    const parsed = inquiriesQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
    const [inquiries, byStatus] = await Promise.all([
      this.inquiries.listForHotel(hotel.id, {
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
        take: parsed.data.take ?? 100,
      }),
      this.inquiries.countByStatus(hotel.id),
    ]);
    return { inquiries: inquiries.map(toInquiry), byStatus };
  }

  @Patch('inquiries/:id')
  @RequirePermission('inquiry:manage')
  @HotelScoped()
  @ForIndustry('hotel')
  async updateInquiry(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = inquiryPatchSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);

    const inquiry = await this.inquiries.findById(id);
    if (!inquiry || inquiry.hotelId !== hotel.id) throw new NotFoundException('Enquiry not found.');

    const updated = await this.inquiries.transition({
      inquiryId: inquiry.id,
      toStatus: parsed.data.status,
      actorType: 'staff',
      actorId: actor.userId,
    });
    if (!updated) throw new NotFoundException('Enquiry not found.');

    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'inquiry.status',
      targetType: 'inquiry',
      targetId: inquiry.id,
      metadata: { from: inquiry.status, to: parsed.data.status },
    });
    return { inquiry: toInquiry(updated) };
  }

  @Get('leads')
  @RequirePermission('lead:read')
  @HotelScoped()
  async listLeads(@CurrentHotel() hotel: Hotel, @Query() query: Record<string, unknown>) {
    const parsed = leadsQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
    const [leads, byStatus] = await Promise.all([
      this.leads.listForHotel(hotel.id, { ...parsed.data, take: parsed.data.take ?? 100 }),
      this.leads.countByStatus(hotel.id),
    ]);
    return { leads: leads.map(toLead), byStatus };
  }

  @Patch('leads/:id')
  @RequirePermission('lead:manage')
  @HotelScoped()
  async updateLead(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = leadPatchSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);

    const lead = await this.leads.findById(id);
    if (!lead || lead.hotelId !== hotel.id) throw new NotFoundException('Lead not found.');

    const updated = await this.leads.update(lead.id, { status: parsed.data.status });
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'lead.status',
      targetType: 'lead',
      targetId: lead.id,
      metadata: { from: lead.status, to: parsed.data.status },
    });
    return { lead: toLead(updated) };
  }

  @Get('gaps')
  @RequirePermission('kb:read')
  @HotelScoped()
  async listGaps(@CurrentHotel() hotel: Hotel, @Query() query: Record<string, unknown>) {
    const parsed = gapsQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
    const gaps = await this.gaps.listForHotel(hotel.id, {
      status: parsed.data.status ?? 'open',
      take: parsed.data.take ?? 100,
    });
    return { gaps: gaps.map(toGap) };
  }

  /**
   * Answering a gap adds a staff answer to the knowledge base the bot reads.
   * It is queued like any other source; the gap is answered at once so it
   * leaves the open list, and the answer goes live when indexing finishes.
   */
  @Post('gaps/:id/answer')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async answerGap(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.publishGapAnswer(hotel, actor, id, body, 'gap.answer');
  }

  /** Edits a published answer: a new version of the same source. */
  @Patch('gaps/:id/answer')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async editGapAnswer(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.publishGapAnswer(hotel, actor, id, body, 'gap.answer.edit');
  }

  private async publishGapAnswer(
    hotel: Hotel,
    actor: Actor,
    id: string,
    body: unknown,
    action: string,
  ) {
    const parsed = gapAnswerSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
    const gap = await this.findGap(hotel, id);
    if (gap.status === 'dismissed') {
      throw new BadRequestException('This question was dismissed.');
    }

    const result = await this.ingestion.enqueue({
      hotelId: hotel.id,
      type: 'staff_answer',
      externalKey: gapSourceKey(gap.id),
      title: gap.question.slice(0, 200).padEnd(3, '?'),
      body: `Question: ${gap.question}\n\nAnswer: ${parsed.data.answer}`,
      metadata: { gapId: gap.id, answeredBy: actor.userId },
    });
    await this.gaps.markAnswered(gap.id, result.sourceId, {
      text: parsed.data.answer,
      by: actor.userId,
    });
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action,
      targetType: 'knowledge_gap',
      targetId: gap.id,
      metadata: { sourceId: result.sourceId, version: result.version, status: result.status },
    });
    return { answered: true, sourceId: result.sourceId, status: result.status };
  }

  @Post('gaps/:id/dismiss')
  @RequirePermission('kb:manage')
  @HotelScoped()
  async dismissGap(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    const gap = await this.findGap(hotel, id);
    await this.gaps.dismiss(gap.id);
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'gap.dismiss',
      targetType: 'knowledge_gap',
      targetId: gap.id,
    });
    return { dismissed: true };
  }

  private async findGap(hotel: Hotel, id: string): Promise<KnowledgeGap> {
    const gap = await this.gaps.findById(id);
    if (!gap || gap.hotelId !== hotel.id) throw new NotFoundException('Question not found.');
    return gap;
  }
}

function toLead(lead: Lead) {
  return {
    id: lead.id,
    conversationId: lead.conversationId,
    name: lead.name,
    phone: lead.phone,
    username: lead.username,
    email: lead.email,
    source: lead.source,
    status: lead.status,
    intent: lead.intent,
    lastActivityAt: lead.lastActivityAt,
    createdAt: lead.createdAt,
  };
}

function toGap(gap: KnowledgeGap) {
  return {
    id: gap.id,
    question: gap.question,
    occurrences: gap.occurrences,
    status: gap.status,
    conversationId: gap.conversationId,
    lastAskedAt: gap.lastAskedAt,
    createdAt: gap.createdAt,
    // The published answer, or the draft left when it was taken down or asked again.
    answer: gap.answer ?? null,
    answeredAt: gap.answeredAt ?? null,
    reaskedAt: gap.reaskedAt ?? null,
    sourceKey: gap.answer ? gapSourceKey(gap.id) : null,
  };
}

/**
 * The enquiry as the inbox needs it: what the guest asked for, who they are,
 * and where to answer. Rate fields are present only for staff who quoted
 * through a provider; the bot never writes them.
 */
function toInquiry(inquiry: Inquiry) {
  return {
    id: inquiry.id,
    conversationId: inquiry.conversationId,
    leadId: inquiry.leadId,
    status: inquiry.status,
    stay: {
      checkIn: inquiry.stay.checkIn,
      checkOut: inquiry.stay.checkOut,
      adults: inquiry.stay.adults,
      children: inquiry.stay.children,
      rooms: inquiry.stay.rooms,
    },
    room: inquiry.room
      ? {
          name: inquiry.room.name,
          nightlyRate: inquiry.room.nightlyRate,
          currency: inquiry.room.currency,
        }
      : null,
    guest: {
      name: inquiry.guest?.name ?? null,
      phone: inquiry.guest?.phone ?? null,
      email: inquiry.guest?.email ?? null,
    },
    notes: inquiry.notes,
    // From the booking form (empty for enquiries collected in chat).
    childAges: inquiry.childAges ?? [],
    specialRequests: inquiry.specialRequests ?? null,
    createdAt: inquiry.createdAt,
    updatedAt: inquiry.updatedAt,
  };
}

/** The knowledge source a gap's staff answer is published under. */
export function gapSourceKey(gapId: string): string {
  return `gap-${gapId.slice(0, 24)}`;
}
