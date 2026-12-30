import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { SentryGlobalFilter, SentryModule } from '@sentry/nestjs/setup';
import { AuthModule } from './auth/auth.module';
import { PermissionGuard } from './auth/guards/permission.guard';
import { SessionGuard } from './auth/guards/session.guard';
import { ConfigModule } from './config/config.module';
import { ContentModule } from './content/content.module';
import { DirectBookingModule } from './booking/direct/direct-booking.module';
import { OrdersModule } from './retail/orders/orders.module';
import { ProductsModule } from './retail/products/products.module';
import { RealtyModule } from './realty/realty.module';
import { InstagramPublishModule } from './retail/instagram/publish.module';
import { ReservationsModule } from './reservations/reservations.module';
import { ConversationsModule } from './conversations/conversations.module';
import { RealtimeModule } from './realtime/realtime.module';
import { InsightsModule } from './insights/insights.module';
import { HealthModule } from './health/health.module';
import { HotelsModule } from './hotels/hotels.module';
import { JobsModule } from './jobs/jobs.module';
import { AgentModule } from './agent/agent.module';
import { KnowledgeModule } from './knowledge/knowledge.module';
import { ObservabilityModule } from './observability/observability.module';
import { PrismaModule } from './prisma/prisma.module';
import { MongoRepositoriesModule } from './prisma/mongo/repositories/repositories.module';
import { WhatsAppModule } from './whatsapp/whatsapp.module';
import { InstagramModule } from './instagram/instagram.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    ConfigModule,
    PrismaModule,
    MongoRepositoriesModule,
    JobsModule,
    ObservabilityModule,
    AuthModule,
    HotelsModule,
    KnowledgeModule,
    ContentModule,
    DirectBookingModule,
    ReservationsModule,
    ProductsModule,
    RealtyModule,
    OrdersModule,
    InstagramPublishModule,
    AgentModule,
    WhatsAppModule,
    InstagramModule,
    ConversationsModule,
    RealtimeModule,
    InsightsModule,
    HealthModule,
  ],
  providers: [
    // Order matters: authenticate first, then authorize.
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
    { provide: APP_FILTER, useClass: SentryGlobalFilter },
  ],
})
export class AppModule {}
