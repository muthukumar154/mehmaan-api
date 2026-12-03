import { Module } from '@nestjs/common';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { ConversationsController } from './conversations.controller';

/** Staff-facing inbox for channel conversations. */
@Module({
  imports: [WhatsAppModule],
  controllers: [ConversationsController],
})
export class ConversationsModule {}
