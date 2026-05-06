import { Module } from '@nestjs/common';
import { PrismaModule } from '../../core/prisma/prisma.module';
import { DictionariesController } from './dictionaries.controller';
import { DictionariesService } from './dictionaries.service';
import { RolesGuard } from '../../core/auth/roles.guard';

@Module({
  imports: [PrismaModule],
  controllers: [DictionariesController],
  // RolesGuard must be in `providers` so Nest can resolve it through
  // DI when `@UseGuards(RolesGuard)` is applied at the controller.
  // FirebaseService is reachable because FirebaseModule is `@Global()`.
  providers: [DictionariesService, RolesGuard],
})
export class DictionariesModule {}
