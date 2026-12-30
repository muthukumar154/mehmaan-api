import { Global, Module } from '@nestjs/common';
import { ContentRepository } from './content.repository';
import { ConversationRepository } from './conversation.repository';
import { HotelRepository } from './hotel.repository';
import { HotelSecretRepository } from './hotel-secret.repository';
import { LeadRepository } from './lead.repository';
import { MessageRepository } from './message.repository';
import { InquiryRepository } from './inquiry.repository';
import {
  MemberRepository,
  OrganizationRepository,
  UserRepository,
} from './organization.repository';
import {
  AuditLogRepository,
  KnowledgeGapRepository,
  WebhookEventRepository,
  DemoRequestRepository,
} from './ops.repository';
import { EmailOutboxRepository, OutboxJobRepository } from './outbox.repository';
import { CallLogRepository } from './call-log.repository';
import { ListingRepository } from './listing.repository';
import { InstagramPublishRepository } from './instagram-publish.repository';
import { BookingLinkRepository } from './booking-link.repository';
import { CalendarRepository, RoomSetupRepository } from './direct-booking.repository';
import { ReservationRepository } from './reservation.repository';
import { OrderRepository } from './order.repository';
import { AiUsageRepository } from './ai-usage.repository';
import { ProductRepository } from './product.repository';
import { InstagramPostRepository } from './instagram-post.repository';
import { ProductVectorRepository } from './product-vector.repository';
import { ProductImageVectorRepository } from './product-image-vector.repository';

const REPOSITORIES = [
  HotelRepository,
  HotelSecretRepository,
  OrganizationRepository,
  MemberRepository,
  UserRepository,
  ConversationRepository,
  MessageRepository,
  LeadRepository,
  InquiryRepository,
  EmailOutboxRepository,
  OutboxJobRepository,
  InstagramPublishRepository,
  CallLogRepository,
  ListingRepository,
  WebhookEventRepository,
  KnowledgeGapRepository,
  AuditLogRepository,
  DemoRequestRepository,
  ContentRepository,
  BookingLinkRepository,
  RoomSetupRepository,
  CalendarRepository,
  ReservationRepository,
  OrderRepository,
  ProductRepository,
  AiUsageRepository,
  InstagramPostRepository,
  ProductVectorRepository,
  ProductImageVectorRepository,
];

/**
 * All MongoDB access goes through these repositories. Services never call
 * Prisma directly, which keeps the Mongo-specific compromises (no joins, no
 * transactions, embedded-document updates) in one place.
 */
@Global()
@Module({
  providers: REPOSITORIES,
  exports: REPOSITORIES,
})
export class MongoRepositoriesModule {}
