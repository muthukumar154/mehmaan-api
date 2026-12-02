import { Global, Module } from '@nestjs/common';
import { KbPrismaService } from './kb-prisma.service';
import { MongoPrismaService } from './mongo-prisma.service';

@Global()
@Module({
  providers: [MongoPrismaService, KbPrismaService],
  exports: [MongoPrismaService, KbPrismaService],
})
export class PrismaModule {}
