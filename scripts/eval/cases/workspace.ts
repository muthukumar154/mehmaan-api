import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import '../../../src/auth/request-context';
import { ConfigService } from '../../../src/config/config.service';
import { HOTEL_DEFAULTS } from '../../../src/hotels/hotel-defaults';
import { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { HotelsController } from '../../../src/hotels/hotels.controller';
import { AdminController } from '../../../src/insights/admin.controller';
import { InsightsController } from '../../../src/insights/insights.controller';
import { PublicController } from '../../../src/insights/public.controller';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { HotelSecretRepository } from '../../../src/prisma/mongo/repositories/hotel-secret.repository';
import { InquiryRepository } from '../../../src/prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../../../src/prisma/mongo/repositories/lead.repository';
import {
  AuditLogRepository,
  DemoRequestRepository,
  KnowledgeGapRepository,
} from '../../../src/prisma/mongo/repositories/ops.repository';
import {
  MemberRepository,
  OrganizationRepository,
  UserRepository,
} from '../../../src/prisma/mongo/repositories/organization.repository';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { assert, assertEqual } from '../assert';

async function rejects<T extends Error>(
  run: () => Promise<unknown>,
  type: new (...args: never[]) => T,
  label: string,
): Promise<T> {
  try {
    await run();
  } catch (error) {
    assert(error instanceof type, `${label}: expected ${type.name}, got ${String(error)}`);
    return error;
  }
  throw new Error(`${label}: expected ${type.name}, but it succeeded`);
}

function codeOf(error: Error): string | undefined {
  const response = (error as { getResponse?: () => unknown }).getResponse?.();
  return (response as { code?: string } | undefined)?.code;
}

/** Settings, team, leads, enquiries, knowledge gaps, the public routes and the admin console. */
export const workspaceCase = {
  name: 'workspace',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL) {
      console.log('  skipped: MONGODB_URL is not set');
      return;
    }

    const hotels = new HotelRepository();
    const organizations = new OrganizationRepository();
    const members = new MemberRepository();
    const users = new UserRepository();
    const conversations = new ConversationRepository();
    const leads = new LeadRepository();
    const inquiries = new InquiryRepository();
    const gaps = new KnowledgeGapRepository();
    const audit = new AuditLogRepository();
    const demoRequests = new DemoRequestRepository();
    const config = new ConfigService();
    const kb = new KnowledgeRepository();
    const ingestion = new IngestionService(kb, new EmbeddingsService(config));
    const secrets = new HotelSecretService(new HotelSecretRepository(), config);

    const hotelsController = new HotelsController(hotels, members, users, secrets, audit);
    const insights = new InsightsController(
      conversations,
      leads,
      inquiries,
      gaps,
      hotels,
      ingestion,
      audit,
      members,
    );
    const publicRoutes = new PublicController(hotels, demoRequests, config);
    const admin = new AdminController(
      hotels,
      organizations,
      members,
      users,
      conversations,
      demoRequests,
      audit,
    );

    const stamp = Date.now();
    const slug = `workspace-eval-${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Workspace Eval',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Workspace Eval Hotel',
      ...HOTEL_DEFAULTS,
    });
    const other = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: randomUUID().replace(/-/g, ''),
      slug: `${slug}-other`,
      name: 'Other Hotel',
      ...HOTEL_DEFAULTS,
    });

    const ownerId = `eval-owner-${stamp}`;
    const ownerMember = await members.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      userId: ownerId,
      role: 'owner',
    });
    const owner = { userId: ownerId, platformAdmin: false, memberships: [] };
    const adminActor = { userId: `eval-admin-${stamp}`, platformAdmin: true, memberships: [] };

    const realUserEmail = `workspace-eval-${stamp}@example.test`;
    const realUser = await mongoClient.user.create({
      data: { id: `eval-user-${stamp}`, email: realUserEmail, name: 'Eval Owner' },
    });
    const createdSlug = `${slug}-new`;
    const demoEmail = `demo-${stamp}@example.test`;
    const kbAvailable = Boolean(process.env.KB_DATABASE_URL);

    try {
      // ── Settings ─────────────────────────────────────────────────────
      const updated = await hotelsController.update(hotel, owner, {
        name: 'Workspace Eval Hotel & Spa',
        contact: { phone: '+91 98000 00000', email: '' },
        persona: { agentName: 'Asha', greeting: 'Namaste!' },
        showPrices: true,
      });
      assertEqual(updated.hotel.name, 'Workspace Eval Hotel & Spa', 'name saved');
      assertEqual(updated.hotel.persona.agentName, 'Asha', 'persona merged');
      assertEqual(
        updated.hotel.persona.tone,
        HOTEL_DEFAULTS.persona.tone,
        'untouched persona kept',
      );
      assertEqual(updated.hotel.contact?.email ?? null, null, 'empty text clears a field');
      assertEqual(updated.hotel.provider.showPrices, true, 'price toggle saved');
      assertEqual(updated.hotel.agent.orchestrator, false, 'specialist agents off by default');

      // The specialist-agent switch is platform-only now (admin console).
      await rejects(
        () => hotelsController.update(hotel, owner, { orchestrator: true }),
        BadRequestException,
        'owners cannot switch specialist agents',
      );
      await rejects(
        () => hotelsController.update(hotel, owner, { slug: 'hijack' }),
        BadRequestException,
        'unknown settings are refused',
      );

      const channels = await hotelsController.channels(hotel);
      assertEqual(channels.whatsapp.credentials, false, 'no WhatsApp token reported');
      assert(!('token' in channels.instagram), 'channel status never carries a token');

      // ── Team ─────────────────────────────────────────────────────────
      const team = await hotelsController.listMembers(hotel);
      assertEqual(team.members.length, 1, 'one member');
      const noPassword = await rejects(
        () => hotelsController.addMember(hotel, owner, { email: `nobody-${stamp}@example.test` }),
        BadRequestException,
        'new account needs a password',
      );
      assertEqual(codeOf(noPassword), 'password_required', 'with a clear code');
      const linked = await hotelsController.addMember(hotel, owner, {
        email: realUserEmail,
        role: 'staff',
      });
      assertEqual(linked.createdAccount, false, 'existing account is linked, not created');
      await rejects(
        () => hotelsController.addMember(hotel, owner, { email: realUserEmail }),
        ConflictException,
        'no duplicate membership',
      );
      const self = await rejects(
        () => hotelsController.removeMember(hotel, owner, ownerMember.id),
        ConflictException,
        'cannot remove yourself',
      );
      assertEqual(codeOf(self), 'self', 'self-removal code');
      const removed = await hotelsController.removeMember(hotel, owner, linked.member.id);
      assertEqual(removed.removed, true, 'teammate removed');

      // ── Leads ────────────────────────────────────────────────────────
      const lead = await leads.create({
        hotelId: hotel.id,
        name: 'Kiran Rao',
        phone: '919800000077',
        source: 'whatsapp',
      });
      await leads.create({ hotelId: other.id, name: 'Other guest', source: 'instagram' });
      let leadPage = await insights.listLeads(hotel, owner, { q: 'kiran' });
      assertEqual(leadPage.leads.length, 1, 'lead search by name');
      assertEqual(leadPage.byStatus.new, 1, 'status counts');
      const moved = await insights.updateLead(hotel, owner, lead.id, { status: 'booked' });
      assertEqual(moved.lead.status, 'booked', 'lead status updated');
      leadPage = await insights.listLeads(hotel, owner, { status: 'booked' });
      assertEqual(leadPage.leads.length, 1, 'status filter');
      const foreign = (await leads.listForHotel(other.id))[0];
      await rejects(
        () => insights.updateLead(hotel, owner, foreign.id, { status: 'lost' }),
        NotFoundException,
        "another hotel's lead is a 404",
      );

      // ── Enquiries ───────────────────────────────────────────────────
      const inquiry = await inquiries.create({
        hotelId: hotel.id,
        leadId: lead.id,
        stay: { checkIn: '2027-02-10', checkOut: '2027-02-12', adults: 2, rooms: 1 },
        guest: { name: 'Kiran Rao', phone: '919800000077' },
      });
      let inquiryPage = await insights.listInquiries(hotel, { status: 'collecting' });
      assertEqual(inquiryPage.inquiries.length, 1, 'enquiry listed');
      assertEqual(inquiryPage.inquiries[0].stay.checkIn, '2027-02-10', 'stay dates returned');
      assertEqual(inquiryPage.byStatus.collecting, 1, 'enquiry status counts');
      const quoted = await insights.updateInquiry(hotel, owner, inquiry.id, { status: 'quoted' });
      assertEqual(quoted.inquiry.status, 'quoted', 'staff move an enquiry');
      const events = await mongoClient.inquiryEvent.findMany({
        where: { inquiryId: inquiry.id, toStatus: 'quoted' },
      });
      assertEqual(events.length, 1, 'status change is recorded as an event');
      assertEqual(events[0].actorType, 'staff', 'the actor is recorded');
      inquiryPage = await insights.listInquiries(hotel, {});
      assertEqual(inquiryPage.byStatus.quoted, 1, 'status counts follow the move');
      await rejects(
        () => insights.updateInquiry(hotel, owner, inquiry.id, { status: 'collecting' }),
        BadRequestException,
        'system statuses cannot be set by hand',
      );

      // ── Knowledge gaps ───────────────────────────────────────────────
      const gap = await gaps.record({
        hotelId: hotel.id,
        question: 'Do you allow pets?',
        normalized: 'do you allow pets',
        hash: `pets-${stamp}`,
      });
      const junk = await gaps.record({
        hotelId: hotel.id,
        question: 'asdfgh',
        normalized: 'asdfgh',
        hash: `junk-${stamp}`,
      });
      let open = await insights.listGaps(hotel, {});
      assertEqual(open.gaps.length, 2, 'open questions listed');
      await insights.dismissGap(hotel, owner, junk.id);
      open = await insights.listGaps(hotel, {});
      assertEqual(open.gaps.length, 1, 'dismissed question leaves the queue');

      if (kbAvailable) {
        const answered = await insights.answerGap(hotel, owner, gap.id, {
          answer: 'Yes, small pets are welcome for ₹500 a night.',
        });
        assert(answered.sourceId, 'answer stored as a knowledge source');
        assertEqual((await gaps.findById(gap.id))?.status, 'answered', 'question marked answered');
        const source = await kb.latestSource(hotel.id, `gap-${gap.id.slice(0, 24)}`);
        assertEqual(source?.type, 'staff_answer', 'staff answer source');
        const body = (source?.metadata as { body?: string } | null)?.body ?? '';
        assert(body.includes('₹500'), 'source text is kept for editing');
      } else {
        console.log('  gap answer skipped: KB_DATABASE_URL is not set');
      }

      const overview = await insights.overview(hotel);
      assertEqual(overview.leads.total, 1, 'overview counts leads');
      assertEqual(overview.inquiries.open, 1, 'overview counts open enquiries');
      assertEqual(overview.gaps.open, kbAvailable ? 0 : 1, 'overview counts open questions');

      // ── Public routes ────────────────────────────────────────────────
      const widget = await publicRoutes.hotel(hotel.slug);
      assertEqual(widget.hotel.agentName, 'Asha', 'widget gets the assistant name');
      assert(!('contact' in widget.hotel), 'widget gets no private fields');
      await rejects(
        () =>
          publicRoutes.requestDemo({
            name: 'Bot',
            email: demoEmail,
            hotelName: 'X',
            website: 'spam',
          }),
        BadRequestException,
        'honeypot rejects bots',
      );
      await publicRoutes.requestDemo({
        name: 'Meera Shah',
        email: demoEmail,
        hotelName: 'Lakeview Residency',
        rooms: '24',
      });

      // ── Admin console ────────────────────────────────────────────────
      const consoleView = await admin.overview();
      assert(consoleView.totals.newDemoRequests >= 1, 'admin sees new demo requests');
      assert(
        consoleView.hotels.some((row) => row.slug === hotel.slug && row.members === 1),
        'admin sees hotels with member counts',
      );
      const taken = await rejects(
        () => admin.createHotel(adminActor, { name: 'Dup', slug, owner: { email: realUserEmail } }),
        ConflictException,
        'taken address is refused',
      );
      assertEqual(codeOf(taken), 'slug_taken', 'slug_taken code');
      const created = await admin.createHotel(adminActor, {
        name: 'New Eval Hotel',
        slug: createdSlug,
        city: 'Udaipur',
        owner: { email: realUserEmail },
      });
      assertEqual(created.createdAccount, false, 'existing owner linked');
      assertEqual(created.hotel.address?.city, 'Udaipur', 'city stored');
      const createdHotel = await hotels.findBySlug(createdSlug);
      assert(createdHotel, 'hotel created');
      const createdMembers = await members.listByOrg(createdHotel.organizationId);
      assertEqual(createdMembers[0]?.role, 'owner', 'owner membership created');

      console.log(
        '  settings, team, leads, enquiries, gaps, public routes and admin console verified',
      );
    } finally {
      const createdHotel = await hotels.findBySlug(createdSlug);
      for (const id of [hotel.id, other.id, createdHotel?.id].filter(Boolean) as string[]) {
        await mongoClient.inquiryEvent.deleteMany({ where: { hotelId: id } });
        await mongoClient.inquiry.deleteMany({ where: { hotelId: id } });
        await mongoClient.lead.deleteMany({ where: { hotelId: id } });
        await mongoClient.knowledgeGap.deleteMany({ where: { hotelId: id } });
        await mongoClient.auditLog.deleteMany({ where: { hotelId: id } });
        if (kbAvailable) await kb.deleteHotelData(id).catch(() => undefined);
        await mongoClient.hotel.delete({ where: { id } }).catch(() => undefined);
      }
      for (const orgId of [organization.id, createdHotel?.organizationId].filter(
        Boolean,
      ) as string[]) {
        await mongoClient.member.deleteMany({ where: { organizationId: orgId } });
        await mongoClient.organization.delete({ where: { id: orgId } }).catch(() => undefined);
      }
      await mongoClient.demoRequest.deleteMany({ where: { email: demoEmail } });
      await mongoClient.user.delete({ where: { id: realUser.id } }).catch(() => undefined);
    }
  },
};
