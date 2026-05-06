import { Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { AnalyticsService } from './analytics.service';
import { AnalyticsFiltersService } from './analytics.filters.service';
import { RolesGuard } from '../../core/auth/roles.guard';
import { Roles } from '../../core/auth/roles.decorator';
import { AnalyticsPeriod, AnalyticsFilters } from './analytics.types';

/**
 * Analytics REST surface.
 *
 *   GET /analytics/dashboard           — legacy single-shot dashboard
 *   GET /analytics/cancellations       — Dashboard A (Fact 1)
 *   GET /analytics/supply              — Dashboard B (Fact 2)
 *   GET /analytics/filter-options      — dropdown lists for the FilterBar
 *
 * All routes are Admin / System only — the payloads contain
 * cross-clinic financial data.
 *
 * Filter contract (cancellations + supply):
 *   ?startDate=YYYY-MM-DD             inclusive lower bound
 *   ?endDate=YYYY-MM-DD               EXCLUSIVE upper bound
 *   ?granularity=day|week|month|year  time-series bucketing
 *   ?clinicId=3
 *   ?cityId=2
 *   ?materialCategoryId=7
 *   ?doctorSpecializationId=4
 *   ?procedureCategoryId=11
 *
 * Every filter is optional. The service applies whichever ones are
 * present to the appropriate WHERE clause — see
 * `AnalyticsFiltersService.buildCancellationsWhere` and
 * `buildSupplyWhere` for the dynamic SQL pattern.
 */
@Controller('analytics')
@UseGuards(RolesGuard)
@Roles('Admin', 'System')
export class AnalyticsController {
  constructor(
    private readonly service: AnalyticsService,
    private readonly filters: AnalyticsFiltersService,
  ) {}

  // ---- Legacy single-shot dashboard (kept for backward compat) ----
  @Get('dashboard')
  async dashboard(
    @Query('period') period?: string,
    @Query('clinicId') clinicId?: string,
  ) {
    const safePeriod = (
      ['30d', '90d', '6m', '12m', 'ytd'] as AnalyticsPeriod[]
    ).includes(period as AnalyticsPeriod)
      ? (period as AnalyticsPeriod)
      : '12m';
    const safeClinicId = clinicId ? Number(clinicId) || null : null;
    return this.service.getDashboardMetrics(safePeriod, safeClinicId);
  }

  // ---- Dashboard A: Premium Cancellations ----
  @Get('cancellations')
  async cancellations(@Query() q: Record<string, string>) {
    return this.filters.getCancellationsDashboard(this.parseFilters(q));
  }

  // ---- Dashboard B: Supply Logistics & Budgets ----
  @Get('supply')
  async supply(@Query() q: Record<string, string>) {
    return this.filters.getSupplyDashboard(this.parseFilters(q));
  }

  // ---- Filter dropdown options ----
  @Get('filter-options')
  async filterOptions() {
    return this.filters.getFilterOptions();
  }

  // ---- ETL trigger / status ----
  // Long-running operation — run synchronously so the FE can show a
  // proper loading state and reflect the new timestamp on resolution.
  // For pipelines that take >30s we'd want a job queue instead, but
  // the current sp_RunFullETL completes well within request timeout.
  @Post('etl/run')
  @HttpCode(200)
  async runEtl() {
    return this.filters.runFullEtl();
  }

  @Get('etl/status')
  async etlStatus() {
    return this.filters.getEtlStatus();
  }

  /**
   * Parse the query-string into a typed filter object. We DO NOT
   * trust query strings — every numeric is coerced via `Number()`
   * (the service `normaliseFilters` does the final validation), and
   * every value is parametrised by Prisma when interpolated into
   * `$queryRaw`. This means even if a user sends
   * `?clinicId=1; DROP TABLE Clinics`, Prisma binds `'1; DROP …'`
   * as a single parameter — SQL injection is impossible.
   */
  private parseFilters(q: Record<string, string>): Partial<AnalyticsFilters> {
    return {
      startDate: q.startDate || null,
      endDate: q.endDate || null,
      granularity: (q.granularity as AnalyticsFilters['granularity']) || 'month',
      clinicId: q.clinicId ? Number(q.clinicId) : null,
      cityId: q.cityId ? Number(q.cityId) : null,
      materialCategoryId: q.materialCategoryId ? Number(q.materialCategoryId) : null,
      // Both filters below are STRINGS — `Dim_Doctor` and
      // `Dim_Procedure` carry only `…Name` columns for these
      // dimensions, no surrogate IDs. FE sends the name.
      doctorSpecializationName: q.doctorSpecializationName || null,
      procedureCategoryName: q.procedureCategoryName || null,
    };
  }
}
