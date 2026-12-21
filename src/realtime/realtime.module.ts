import { Global, Module } from '@nestjs/common';
import { ConnectionCloser } from '../common/connection-closer';
import { RealtimeController } from './realtime.controller';
import { RealtimeService } from './realtime.service';

/** Global so any service can publish without importing this module. */
@Global()
@Module({
  controllers: [RealtimeController],
  providers: [RealtimeService, ConnectionCloser],
  exports: [RealtimeService],
})
export class RealtimeModule {}
