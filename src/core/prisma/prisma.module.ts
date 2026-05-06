import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { DwhPrismaService } from './dwh-prisma.service';

@Global()
@Module({
  providers: [PrismaService, DwhPrismaService],
  exports: [PrismaService, DwhPrismaService],
})
export class PrismaModule {}