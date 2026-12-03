import { Global, Module } from '@nestjs/common';
import { ConversationRepository } from './conversation.repository';
import { HotelRepository } from './hotel.repository';
import { HotelSecretRepository } from './hotel-secret.repository';
import { LeadRepository } from './lead.repository';
import { MessageRepository } from './message.repository';
import { InquiryRepository } from './inquiry.repository';
import { MemberRepository, OrganizationRepository } from './organization.repository';
import {
  AuditLogRepository,
  KnowledgeGapRepository,
  WebhookEventRepository,
} from './ops.repository';
import { EmailOutboxRepository, OutboxJobRepository } from './outbox.repository';

const REPOSITORIES = [
  HotelRepository,
  HotelSecretRepository,
  OrganizationRepository,
  MemberRepository,
  ConversationRepository,
  MessageRepository,
  LeadRepository,
  InquiryRepository,
  EmailOutboxRepository,
  OutboxJobRepository,
  WebhookEventRepository,
  KnowledgeGapRepository,
  AuditLogRepository,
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
