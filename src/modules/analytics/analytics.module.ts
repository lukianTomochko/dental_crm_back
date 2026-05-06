import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { AnalyticsFiltersService } from './analytics.filters.service';
import { RolesGuard } from '../../core/auth/roles.guard';

@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService, AnalyticsFiltersService, RolesGuard],
})
export class AnalyticsModule {}
