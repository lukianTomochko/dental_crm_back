import { Module } from '@nestjs/common';
import { ClinicsController } from './clinics.controller';
import { ClinicsService } from './clinics.service';
import { PrismaModule } from '../../core/prisma/prisma.module';
import { FirebaseModule } from '../../core/firebase/firebase.module';

@Module({
  imports: [PrismaModule, FirebaseModule],
  controllers: [ClinicsController],
  providers: [ClinicsService],
})
export class ClinicsModule {}
