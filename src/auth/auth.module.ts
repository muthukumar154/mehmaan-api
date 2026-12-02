import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { MeController } from './me.controller';

@Module({
  controllers: [MeController],
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}
