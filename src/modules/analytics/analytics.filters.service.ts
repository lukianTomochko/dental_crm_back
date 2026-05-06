import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../core/prisma/prisma.service';
import { DwhPrismaService } from '../../core/prisma/dwh-prisma.service';
import {
  AnalyticsFilters,
  CancellationsDashboardPayload,
  ClinicCancellationSlice,
  CostAnomaly,
  FilterOptionsPayload,
  Granularity,
  SpendByCategory,
  SpendByCity,
  SupplyDashboardPayload,
  TopProcedureByCancellation,
} from './analytics.types';

/**
 * =====================================================================
 * AnalyticsFiltersService
 * =====================================================================
 * Powers the new two-dashboard architecture (Premium Cancellations /
 * Supply Logistics) with filter-driven aggregations.
 *
 * Why a separate service?
 * -----------------------
 * The legacy `AnalyticsService.getDashboardMetrics()` returns a fixed
 * KPI snapshot. The new endpoints need:
 *   1. Dynamic WHERE clauses pushed to the DWH (non-additive metrics
 *      can't be filtered client-side without producing wrong sums).
 *   2. Granularity-aware time bucketing (day / week / month / year).
 *   3. A different output shape per dashboard.
 * Co-locating these here keeps the legacy service untouched.
 *
 * Safe dynamic SQL pattern
 * ------------------------
 * We NEVER do `string += "AND col=" + userInput`. Every dynamic chunk
 * is built with `Prisma.sql\`...\`` and stitched together with
 * `Prisma.join` / `Prisma.empty`. Prisma parametrises every `${value}`
 * interpolation, so SQL injection is impossible even when the chunk
 * is conditional. See `buildCancellationsWhere` below for the canonical
 * example.
 * =====================================================================
 */
@Injectable()
export class AnalyticsFiltersService {
  private readonly logger = new Logger(AnalyticsFiltersService.name);

  /**
   * Last successful ETL run, kept in memory on the singleton
   * `AnalyticsFiltersService` instance. Survives across requests
   * until the Nest process restarts. We try to seed it on first
   * read from the DWH itself (`MAX(ValidFromDateId)` on `Dim_Clinic`
   * — assumes SCD Type 2 columns); the in-memory value wins once
   * we've actually run an ETL during this process lifetime.
   *
   * For a multi-node deployment this would belong in a dedicated
   * `EtlAuditLog` table; for the single-node CRM in scope here the
   * in-memory cache is sufficient and avoids a schema migration.
   */
  private lastEtlSuccessAt: Date | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly dwh: DwhPrismaService,
  ) {}

  // ===================================================================
  //  ETL TRIGGER
  // ===================================================================

  /**
   * Execute `[dbo].[sp_RunFullETL]` on the DWH. Returns the success
   * timestamp so the FE can update its "Last updated" label
   * immediately without a follow-up GET.
   *
   * `$executeRawUnsafe` is appropriate here: the SQL string is a
   * compile-time constant under our full control, no user input is
   * interpolated. Using `$executeRaw` (tagged template) would also
   * work but doesn't accept the DDL-style `EXEC` syntax cleanly on
   * all driver versions — `Unsafe` is the documented escape hatch.
   */
  async runFullEtl(): Promise<{ success: true; lastUpdatedAt: string }> {
    this.logger.log('Running full DWH ETL via [dbo].[sp_RunFullETL] …');
    const start = Date.now();
    try {
      await this.dwh.$executeRawUnsafe('EXEC [dbo].[sp_RunFullETL];');
    } catch (err) {
      this.logger.error(`ETL failed after ${Date.now() - start}ms: ${(err as Error).message}`);
      throw err;
    }
    const finished = new Date();
    this.lastEtlSuccessAt = finished;
    this.logger.log(`ETL completed in ${Date.now() - start}ms`);
    return { success: true, lastUpdatedAt: finished.toISOString() };
  }

  /**
   * Best-effort "last update" for the dashboard banner.
   *
   * Resolution order:
   *   1. The in-memory timestamp set by the most recent successful
   *      `runFullEtl()` in this process.
   *   2. `MAX(ValidFromDateId)` on `Dim_Clinic` interpreted as
   *      `yyyymmdd`. Works if your dimensions use SCD Type 2.
   *   3. `null` — the FE renders "—" in that case.
   */
  async getEtlStatus(): Promise<{ lastUpdatedAt: string | null }> {
    // In-memory timestamp wins — it was set by the most recent
    // successful runFullEtl() in this process and is more precise
    // than sys.tables (which reflects DDL/DML, not our ETL run time).
    if (this.lastEtlSuccessAt) {
      return { lastUpdatedAt: this.lastEtlSuccessAt.toISOString() };
    }
    // Fallback: use SQL Server's own metadata — the latest
    // modify_date across the two fact tables tells us when rows
    // were last written, which is the correct "DWH last updated"
    // timestamp the dashboard banner should show on first load.
    try {
      const rows = await this.dwh.$queryRaw<{ lastUpdate: Date | null }[]>(Prisma.sql`
        SELECT MAX(modify_date) AS lastUpdate
        FROM sys.tables
        WHERE name IN (
          'PeriodicFact_MonthlySupplyDeliveries',
          'TransactionFact_CancelledPremiumBookings'
        )
      `);
      const ts = rows[0]?.lastUpdate;
      if (ts) {
        return { lastUpdatedAt: new Date(ts).toISOString() };
      }
    } catch (err) {
      this.logger.debug(`getEtlStatus sys.tables query failed: ${(err as Error).message}`);
    }
    return { lastUpdatedAt: null };
  }

  // ===================================================================
  //  PUBLIC API
  // ===================================================================

  async getCancellationsDashboard(
    rawFilters: Partial<AnalyticsFilters>,
  ): Promise<CancellationsDashboardPayload> {
    const filters = this.normaliseFilters(rawFilters);
    const notes: string[] = [];
    let dwhHealth: 'ok' | 'error' = 'ok';

    const [kpis, byClinic, topProcedures, timeSeries] = await Promise.all([
      this.cancellationsKpis(filters).catch((e) => {
        dwhHealth = 'error';
        notes.push(`KPIs: ${(e as Error).message}`);
        return {
          totalCancellations: 0,
          avgCancellationImpact: 0,
          avgIdleScore: 0,
          affectedClinics: 0,
        };
      }),
      this.cancellationsByClinic(filters).catch((e) => {
        dwhHealth = 'error';
        notes.push(`byClinic: ${(e as Error).message}`);
        return [] as ClinicCancellationSlice[];
      }),
      this.topProceduresByCancellation(filters, 5).catch((e) => {
        dwhHealth = 'error';
        notes.push(`topProcedures: ${(e as Error).message}`);
        return [] as TopProcedureByCancellation[];
      }),
      this.cancellationsTimeSeries(filters).catch((e) => {
        dwhHealth = 'error';
        notes.push(`timeSeries: ${(e as Error).message}`);
        return [];
      }),
    ]);

    return {
      filters,
      generatedAt: new Date().toISOString(),
      kpis,
      byClinic,
      topProcedures,
      timeSeries,
      health: { dwh: dwhHealth, notes: notes.length ? notes : undefined },
    };
  }

  async getSupplyDashboard(
    rawFilters: Partial<AnalyticsFilters>,
  ): Promise<SupplyDashboardPayload> {
    const filters = this.normaliseFilters(rawFilters);
    const notes: string[] = [];
    let dwhHealth: 'ok' | 'error' = 'ok';

    const [kpis, byCategory, byCity, timeSeries, anomalies] = await Promise.all([
      this.supplyKpis(filters).catch((e) => {
        dwhHealth = 'error';
        notes.push(`KPIs: ${(e as Error).message}`);
        return { totalSpend: 0, avgGrowthRate: 0, trackedCategories: 0, trackedClinics: 0 };
      }),
      this.supplyByCategory(filters).catch((e) => {
        dwhHealth = 'error';
        notes.push(`byCategory: ${(e as Error).message}`);
        return [] as SpendByCategory[];
      }),
      this.supplyByCity(filters).catch((e) => {
        dwhHealth = 'error';
        notes.push(`byCity: ${(e as Error).message}`);
        return [] as SpendByCity[];
      }),
      this.supplyTimeSeries(filters).catch((e) => {
        dwhHealth = 'error';
        notes.push(`timeSeries: ${(e as Error).message}`);
        return [];
      }),
      this.supplyAnomalies(filters, 5).catch((e) => {
        dwhHealth = 'error';
        notes.push(`anomalies: ${(e as Error).message}`);
        return [] as CostAnomaly[];
      }),
    ]);

    return {
      filters,
      generatedAt: new Date().toISOString(),
      kpis,
      byCategory,
      byCity,
      timeSeries,
      anomalies,
      health: { dwh: dwhHealth, notes: notes.length ? notes : undefined },
    };
  }

  /**
   * Lightweight lookup endpoint feeding the FilterBar dropdowns.
   * Pulls from OLTP (the source of truth for dimensions). Names are
   * already in `Dim_*` tables on the DWH side too, but querying OLTP
   * keeps the page responsive when the DWH is offline.
   */
  async getFilterOptions(): Promise<FilterOptionsPayload> {
    const [clinics, cities, matCats, docSpecs, procCats] = await Promise.all([
      this.prisma.clinics.findMany({
        select: { ClinicID: true, ClinicName: true },
        orderBy: { ClinicName: 'asc' },
      }),
      this.prisma.cities.findMany({
        select: { CityID: true, CityName: true },
        orderBy: { CityName: 'asc' },
      }),
      this.prisma.materialCategories.findMany({
        select: { MaterialCategoryID: true, MaterialCategoryName: true },
        orderBy: { MaterialCategoryName: 'asc' },
      }),
      this.prisma.doctorSpecializations.findMany({
        select: { DoctorSpecializationID: true, DoctorSpecializationName: true },
        orderBy: { DoctorSpecializationName: 'asc' },
      }),
      this.prisma.procedureCategories.findMany({
        select: { ProcedureCategoryID: true, ProcedureCategoryName: true },
        orderBy: { ProcedureCategoryName: 'asc' },
      }),
    ]);
    return {
      clinics: clinics.map((c) => ({ id: c.ClinicID, name: c.ClinicName || '' })),
      cities: cities.map((c) => ({ id: c.CityID, name: c.CityName || '' })),
      materialCategories: matCats.map((c) => ({
        id: c.MaterialCategoryID,
        name: c.MaterialCategoryName || '',
      })),
      doctorSpecializations: docSpecs.map((c) => ({
        id: c.DoctorSpecializationID,
        name: c.DoctorSpecializationName || '',
      })),
      procedureCategories: procCats.map((c) => ({
        id: c.ProcedureCategoryID,
        name: c.ProcedureCategoryName || '',
      })),
    };
  }

  // ===================================================================
  //  CANCELLATIONS DASHBOARD (Fact 1)
  // ===================================================================

  private async cancellationsKpis(filters: AnalyticsFilters) {
    const where = this.buildCancellationsWhere(filters);
    const rows = await this.dwh.$queryRaw<
      {
        totalCancellations: bigint;
        avgCancellationImpact: number | null;
        avgIdleScore: number | null;
        affectedClinics: bigint;
      }[]
    >(Prisma.sql`
      SELECT
        COUNT(f.FactCancelledBookingId)                                  AS totalCancellations,
        AVG(CAST(f.CancellationImpact AS DECIMAL(18, 4)))                AS avgCancellationImpact,
        AVG(CAST(f.RelativeIdleScore  AS DECIMAL(18, 4)))                AS avgIdleScore,
        COUNT(DISTINCT f.ClinicId)                                       AS affectedClinics
      FROM TransactionFact_CancelledPremiumBookings f
      INNER JOIN Dim_Date dt ON dt.DateId = f.ProcedureBookingDateId
      ${where}
    `);
    const r = rows[0];
    return {
      totalCancellations: Number(r?.totalCancellations || 0),
      avgCancellationImpact: round4(Number(r?.avgCancellationImpact || 0)),
      avgIdleScore: round4(Number(r?.avgIdleScore || 0)),
      affectedClinics: Number(r?.affectedClinics || 0),
    };
  }

  private async cancellationsByClinic(
    filters: AnalyticsFilters,
  ): Promise<ClinicCancellationSlice[]> {
    const where = this.buildCancellationsWhere(filters);
    const rows = await this.dwh.$queryRaw<
      { clinicId: number; clinicName: string; count: bigint; average: number | null }[]
    >(Prisma.sql`
      SELECT
        c.ClinicId                                              AS clinicId,
        c.ClinicName                                            AS clinicName,
        COUNT(f.FactCancelledBookingId)                         AS count,
        AVG(CAST(f.CancellationImpact AS DECIMAL(18, 4)))       AS average
      FROM TransactionFact_CancelledPremiumBookings f
      INNER JOIN Dim_Clinic c ON c.ClinicId = f.ClinicId
      INNER JOIN Dim_Date  dt ON dt.DateId  = f.ProcedureBookingDateId
      ${where}
      GROUP BY c.ClinicId, c.ClinicName
      ORDER BY count DESC
    `);
    return rows.map((r) => ({
      clinicId: Number(r.clinicId),
      clinicName: r.clinicName,
      total: Number(r.count || 0),
      average: round4(Number(r.average || 0)),
      count: Number(r.count || 0),
    }));
  }

  /**
   * "Top N premium procedures by cancellation volume" — horizontal
   * bar chart on Dashboard A. Joined to `Dim_Procedure` for the name.
   *
   * NOTE: this assumes the DWH has `Dim_Procedure(ProcedureId,
   * ProcedureName)`. If your dimension is named differently, swap
   * the JOIN target on a single line below.
   */
  private async topProceduresByCancellation(
    filters: AnalyticsFilters,
    topN: number,
  ): Promise<TopProcedureByCancellation[]> {
    const where = this.buildCancellationsWhere(filters);
    const rows = await this.dwh.$queryRaw<
      { procedureId: number; procedureName: string; cancellations: bigint }[]
    >(Prisma.sql`
      SELECT TOP (${topN})
        p.ProcedureId                                  AS procedureId,
        p.ProcedureName                                AS procedureName,
        COUNT(f.FactCancelledBookingId)                AS cancellations
      FROM TransactionFact_CancelledPremiumBookings f
      INNER JOIN Dim_Procedure p ON p.ProcedureId = f.ProcedureId
      INNER JOIN Dim_Date     dt ON dt.DateId     = f.ProcedureBookingDateId
      ${where}
      GROUP BY p.ProcedureId, p.ProcedureName
      ORDER BY cancellations DESC
    `);
    return rows.map((r) => ({
      procedureId: Number(r.procedureId),
      procedureName: r.procedureName,
      cancellations: Number(r.cancellations || 0),
    }));
  }

  private async cancellationsTimeSeries(filters: AnalyticsFilters) {
    const where = this.buildCancellationsWhere(filters);
    const bucket = this.dateBucket('dt', filters.granularity || 'month');

    const rows = await this.dwh.$queryRaw<
      { bucketKey: string; cancellations: bigint; avgImpact: number | null }[]
    >(Prisma.sql`
      SELECT
        ${bucket.expr}                                              AS bucketKey,
        COUNT(f.FactCancelledBookingId)                             AS cancellations,
        AVG(CAST(f.CancellationImpact AS DECIMAL(18, 4)))           AS avgImpact
      FROM TransactionFact_CancelledPremiumBookings f
      INNER JOIN Dim_Date dt ON dt.DateId = f.ProcedureBookingDateId
      ${where}
      GROUP BY ${bucket.expr}
      ORDER BY ${bucket.expr}
    `);
    return rows.map((r) => ({
      bucketKey: r.bucketKey,
      bucketLabel: bucket.toLabel(r.bucketKey),
      cancellations: Number(r.cancellations || 0),
      avgImpact: round4(Number(r.avgImpact || 0)),
    }));
  }

  // ===================================================================
  //  SUPPLY DASHBOARD (Fact 2)
  // ===================================================================

  private async supplyKpis(filters: AnalyticsFilters) {
    const where = this.buildSupplyWhere(filters);
    const rows = await this.dwh.$queryRaw<
      {
        totalSpend: number | null;
        avgGrowthRate: number | null;
        trackedCategories: bigint;
        trackedClinics: bigint;
      }[]
    >(Prisma.sql`
      SELECT
        SUM(CAST(f.CategoryMonthlySpend AS DECIMAL(18, 2)))    AS totalSpend,
        AVG(CAST(f.CategoryGrowthRate   AS DECIMAL(18, 4)))    AS avgGrowthRate,
        COUNT(DISTINCT f.MaterialCategoryId)                   AS trackedCategories,
        COUNT(DISTINCT f.ClinicId)                             AS trackedClinics
      FROM PeriodicFact_MonthlySupplyDeliveries f
      INNER JOIN Dim_MonthSnapshot d ON d.MonthSnapshotId = f.MonthSnapshotId
      ${where}
    `);
    const r = rows[0];
    return {
      totalSpend: round2(Number(r?.totalSpend || 0)),
      avgGrowthRate: round4(Number(r?.avgGrowthRate || 0)),
      trackedCategories: Number(r?.trackedCategories || 0),
      trackedClinics: Number(r?.trackedClinics || 0),
    };
  }

  private async supplyByCategory(filters: AnalyticsFilters): Promise<SpendByCategory[]> {
    const where = this.buildSupplyWhere(filters);
    const rows = await this.dwh.$queryRaw<
      {
        categoryId: number;
        categoryName: string;
        spend: number | null;
        growthRate: number | null;
      }[]
    >(Prisma.sql`
      SELECT
        f.MaterialCategoryId                                   AS categoryId,
        m.MaterialCategoryName                                 AS categoryName,
        SUM(CAST(f.CategoryMonthlySpend AS DECIMAL(18, 2)))    AS spend,
        AVG(CAST(f.CategoryGrowthRate   AS DECIMAL(18, 4)))    AS growthRate
      FROM PeriodicFact_MonthlySupplyDeliveries f
      INNER JOIN Dim_MonthSnapshot     d ON d.MonthSnapshotId    = f.MonthSnapshotId
      INNER JOIN Dim_MaterialCategory  m ON m.MaterialCategoryId = f.MaterialCategoryId
      ${where}
      GROUP BY f.MaterialCategoryId, m.MaterialCategoryName
      ORDER BY spend DESC
    `);
    return rows.map((r) => ({
      categoryId: Number(r.categoryId),
      categoryName: r.categoryName,
      spend: round2(Number(r.spend || 0)),
      growthRate: round4(Number(r.growthRate || 0)),
    }));
  }

  private async supplyByCity(filters: AnalyticsFilters): Promise<SpendByCity[]> {
    const where = this.buildSupplyWhere(filters);
    // CityId does NOT live on the fact table — it lives on Dim_Clinic.
    // Path: fact → Dim_Clinic (c) → Dim_City (dc)
    const rows = await this.dwh.$queryRaw<
      { cityId: number; cityName: string; spend: number | null }[]
    >(Prisma.sql`
      SELECT
        dc.CityId                                               AS cityId,
        dc.CityName                                             AS cityName,
        SUM(CAST(f.CategoryMonthlySpend AS DECIMAL(18, 2)))     AS spend
      FROM PeriodicFact_MonthlySupplyDeliveries f
      INNER JOIN Dim_MonthSnapshot d  ON d.MonthSnapshotId = f.MonthSnapshotId
      INNER JOIN Dim_Clinic        c  ON c.ClinicId        = f.ClinicId
      INNER JOIN Dim_City          dc ON dc.CityId         = c.CityId
      ${where}
      GROUP BY dc.CityId, dc.CityName
      ORDER BY spend DESC
    `);
    return rows.map((r) => ({
      cityId: Number(r.cityId),
      cityName: r.cityName || `#${r.cityId}`,
      spend: round2(Number(r.spend || 0)),
    }));
  }

  private async supplyTimeSeries(filters: AnalyticsFilters) {
    // The supply fact only has a MONTHLY grain — day/week granularity
    // is meaningless here. Clamp to month or year; if the user picked
    // day/week we silently fall back to month.
    const g = filters.granularity === 'year' ? 'year' : 'month';
    const where = this.buildSupplyWhere(filters);

    if (g === 'year') {
      const rows = await this.dwh.$queryRaw<
        { bucketKey: string; spend: number | null }[]
      >(Prisma.sql`
        SELECT
          CAST(d.SnapshotYear AS VARCHAR(4))                  AS bucketKey,
          SUM(CAST(f.CategoryMonthlySpend AS DECIMAL(18, 2))) AS spend
        FROM PeriodicFact_MonthlySupplyDeliveries f
        INNER JOIN Dim_MonthSnapshot d ON d.MonthSnapshotId = f.MonthSnapshotId
        ${where}
        GROUP BY d.SnapshotYear
        ORDER BY d.SnapshotYear
      `);
      return rows.map((r) => ({
        bucketKey: r.bucketKey,
        bucketLabel: r.bucketKey,
        spend: round2(Number(r.spend || 0)),
      }));
    }

    const rows = await this.dwh.$queryRaw<
      { bucketKey: string; spend: number | null }[]
    >(Prisma.sql`
      SELECT
        CAST(d.SnapshotYear AS VARCHAR(4)) + '-'
          + RIGHT('0' + CAST(d.SnapshotMonth AS VARCHAR(2)), 2)  AS bucketKey,
        SUM(CAST(f.CategoryMonthlySpend AS DECIMAL(18, 2)))      AS spend
      FROM PeriodicFact_MonthlySupplyDeliveries f
      INNER JOIN Dim_MonthSnapshot d ON d.MonthSnapshotId = f.MonthSnapshotId
      ${where}
      GROUP BY d.SnapshotYear, d.SnapshotMonth
      ORDER BY d.SnapshotYear, d.SnapshotMonth
    `);
    return rows.map((r) => ({
      bucketKey: r.bucketKey,
      bucketLabel: monthLabel(r.bucketKey),
      spend: round2(Number(r.spend || 0)),
    }));
  }

  private async supplyAnomalies(
    filters: AnalyticsFilters,
    topN: number,
  ): Promise<CostAnomaly[]> {
    const where = this.buildSupplyWhere(filters);
    const rows = await this.dwh.$queryRaw<
      {
        categoryId: number;
        categoryName: string;
        growthRate: number;
        monthlySpend: number;
      }[]
    >(Prisma.sql`
      ;WITH latest AS (
        SELECT
          f.MaterialCategoryId,
          f.CategoryGrowthRate,
          f.CategoryMonthlySpend,
          ROW_NUMBER() OVER (
            PARTITION BY f.MaterialCategoryId
            ORDER BY d.SnapshotYear DESC, d.SnapshotMonth DESC
          ) AS rn
        FROM PeriodicFact_MonthlySupplyDeliveries f
        INNER JOIN Dim_MonthSnapshot d ON d.MonthSnapshotId = f.MonthSnapshotId
        ${where}
      )
      SELECT TOP (${topN})
        l.MaterialCategoryId                              AS categoryId,
        m.MaterialCategoryName                            AS categoryName,
        CAST(l.CategoryGrowthRate  AS DECIMAL(8, 4))      AS growthRate,
        CAST(l.CategoryMonthlySpend AS DECIMAL(18, 2))    AS monthlySpend
      FROM latest l
      INNER JOIN Dim_MaterialCategory m
        ON m.MaterialCategoryId = l.MaterialCategoryId
      WHERE l.rn = 1
      ORDER BY l.CategoryGrowthRate DESC
    `);
    return rows.map((r) => ({
      categoryId: Number(r.categoryId),
      categoryName: r.categoryName,
      growthRate: Number(r.growthRate || 0),
      monthlySpend: round2(Number(r.monthlySpend || 0)),
    }));
  }

  // ===================================================================
  //  DYNAMIC SQL HELPERS  ← the heart of the refactor
  // ===================================================================

  /**
   * Build the WHERE clause for cancellations queries.
   *
   * Each filter contributes ONE `Prisma.sql` chunk OR `Prisma.empty`
   * if the value is missing. We then `Prisma.join` the non-empty
   * chunks with `' AND '`. This pattern lets us add or remove
   * filters without a single string concatenation, and Prisma
   * parametrises every interpolated value.
   *
   * Worked example from the task description:
   *   "IF clinicId is provided, append AND c.ClinicId = ${clinicId}"
   * is the line `clinicId ? Prisma.sql\`f.ClinicId = ${clinicId}\` : Prisma.empty`.
   */
  private buildCancellationsWhere(f: AnalyticsFilters): Prisma.Sql {
    const parts: Prisma.Sql[] = [];

    // ---- Date range (Dim_Date is aliased `dt`) ----
    if (f.startDate) {
      const ymd = isoToYmd(f.startDate);
      parts.push(
        Prisma.sql`(dt.DateYear * 10000 + dt.DateMonth * 100 + dt.DateDay) >= ${ymd}`,
      );
    }
    if (f.endDate) {
      const ymd = isoToYmd(f.endDate);
      parts.push(
        Prisma.sql`(dt.DateYear * 10000 + dt.DateMonth * 100 + dt.DateDay) < ${ymd}`,
      );
    }

    // ---- Dimensional filters ----
    if (f.clinicId != null) {
      parts.push(Prisma.sql`f.ClinicId = ${f.clinicId}`);
    }
    if (f.procedureCategoryName) {
      // The DWH has NO `ProcedureCategoryId` column anywhere —
      // `Dim_Procedure` carries only `ProcedureCategoryName`
      // (NVARCHAR). So we filter by name string. EXISTS keeps the
      // outer query free of an extra JOIN (some queries already
      // JOIN Dim_Procedure for SELECT fields, but the KPI / byClinic /
      // timeSeries queries don't, and a duplicate JOIN would inflate
      // counts).
      parts.push(Prisma.sql`EXISTS (
        SELECT 1 FROM Dim_Procedure dp
        WHERE dp.ProcedureId = f.ProcedureId
          AND dp.ProcedureCategoryName = ${f.procedureCategoryName}
      )`);
    }
    if (f.doctorSpecializationName) {
      // `Dim_Doctor` has NO id column for specialization — only the
      // string `DoctorSpecializationName`. Same EXISTS pattern as
      // procedure category to avoid duplicate JOINs in queries that
      // already reference `Dim_Doctor` (none currently do, but this
      // future-proofs the chart-by-doctor work).
      parts.push(Prisma.sql`EXISTS (
        SELECT 1 FROM Dim_Doctor dd
        WHERE dd.DoctorId = f.DoctorId
          AND dd.DoctorSpecializationName = ${f.doctorSpecializationName}
      )`);
    }

    return parts.length === 0
      ? Prisma.empty
      : Prisma.sql`WHERE ${Prisma.join(parts, ' AND ')}`;
  }

  /**
   * WHERE for the supply fact.
   *
   * STRICT ALIAS RULE:
   *   `PeriodicFact_MonthlySupplyDeliveries` (alias `f`) carries
   *   `f.ClinicId` and `f.MaterialCategoryId` but NOT `f.CityId`.
   *   City is reached via `Dim_Clinic` (alias `c`), which carries
   *   `c.CityId`. The `supplyByCity` query already JOINs Dim_Clinic;
   *   for the other queries (supplyKpis, supplyByCategory, etc.) that
   *   don't JOIN Dim_Clinic, we add an EXISTS sub-query so the filter
   *   is self-contained and doesn't force extra JOINs that would
   *   change row counts.
   *
   * Caller-side aliases assumed:
   *   `f`  → PeriodicFact_MonthlySupplyDeliveries
   *   `d`  → Dim_MonthSnapshot
   */
  private buildSupplyWhere(f: AnalyticsFilters): Prisma.Sql {
    const parts: Prisma.Sql[] = [];

    if (f.startDate) {
      const ym = isoToYm(f.startDate);
      parts.push(
        Prisma.sql`(d.SnapshotYear * 100 + d.SnapshotMonth) >= ${ym}`,
      );
    }
    if (f.endDate) {
      const ym = isoToYm(f.endDate);
      parts.push(
        Prisma.sql`(d.SnapshotYear * 100 + d.SnapshotMonth) < ${ym}`,
      );
    }
    if (f.clinicId != null) parts.push(Prisma.sql`f.ClinicId = ${f.clinicId}`);
    if (f.cityId != null) {
      // CityId is not on the fact — filter via Dim_Clinic
      parts.push(Prisma.sql`EXISTS (
        SELECT 1 FROM Dim_Clinic c
        WHERE c.ClinicId = f.ClinicId
          AND c.CityId   = ${f.cityId}
      )`);
    }
    if (f.materialCategoryId != null) {
      parts.push(Prisma.sql`f.MaterialCategoryId = ${f.materialCategoryId}`);
    }

    return parts.length === 0
      ? Prisma.empty
      : Prisma.sql`WHERE ${Prisma.join(parts, ' AND ')}`;
  }

  /**
   * Granularity bucketing for `Dim_Date` (alias must be passed in).
   * Returns:
   *   - `expr`  : the SQL expression to use in SELECT/GROUP BY/ORDER BY
   *   - `toLabel(key)` : function to derive a human-readable axis label
   *
   * Bucket strings are designed to sort lexicographically so the
   * `ORDER BY` produces a chronological X-axis without a separate
   * date column.
   */
  private dateBucket(alias: string, g: Granularity) {
    switch (g) {
      case 'day':
        // "2025-04-30"
        return {
          expr: Prisma.raw(
            `CAST(${alias}.DateYear AS VARCHAR(4)) + '-'
             + RIGHT('0' + CAST(${alias}.DateMonth AS VARCHAR(2)), 2) + '-'
             + RIGHT('0' + CAST(${alias}.DateDay   AS VARCHAR(2)), 2)`,
          ),
          toLabel: (k: string) => k.slice(5), // "MM-DD"
        };
      case 'week':
        // ISO week: "2025-W17"
        return {
          expr: Prisma.raw(
            `CAST(${alias}.DateYear AS VARCHAR(4)) + '-W'
             + RIGHT('0' + CAST(
                 DATEPART(ISO_WEEK,
                   DATEFROMPARTS(${alias}.DateYear, ${alias}.DateMonth, ${alias}.DateDay))
                 AS VARCHAR(2)), 2)`,
          ),
          toLabel: (k: string) => k, // "2025-W17"
        };
      case 'year':
        return {
          expr: Prisma.raw(`CAST(${alias}.DateYear AS VARCHAR(4))`),
          toLabel: (k: string) => k,
        };
      case 'month':
      default:
        return {
          expr: Prisma.raw(
            `CAST(${alias}.DateYear AS VARCHAR(4)) + '-'
             + RIGHT('0' + CAST(${alias}.DateMonth AS VARCHAR(2)), 2)`,
          ),
          toLabel: (k: string) => monthLabel(k),
        };
    }
  }

  private normaliseFilters(raw: Partial<AnalyticsFilters>): AnalyticsFilters {
    const toNum = (v: unknown): number | null => {
      if (v == null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const toIsoOrNull = (v: unknown): string | null => {
      if (typeof v !== 'string' || !v) return null;
      // Accept yyyy-mm-dd and the leading 10 chars of an ISO datetime.
      return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;
    };
    const g = (raw.granularity as Granularity) || 'month';
    const validG: Granularity[] = ['day', 'week', 'month', 'year'];

    const trimOrNull = (v: unknown): string | null => {
      if (typeof v !== 'string') return null;
      const t = v.trim();
      return t ? t : null;
    };

    return {
      startDate: toIsoOrNull(raw.startDate),
      endDate: toIsoOrNull(raw.endDate),
      granularity: validG.includes(g) ? g : 'month',
      clinicId: toNum(raw.clinicId),
      cityId: toNum(raw.cityId),
      materialCategoryId: toNum(raw.materialCategoryId),
      doctorSpecializationName: trimOrNull(raw.doctorSpecializationName),
      procedureCategoryName: trimOrNull(raw.procedureCategoryName),
    };
  }
}

// =====================================================================
//  Pure helpers (file-local)
// =====================================================================

const UA_MONTHS = ['Січ', 'Лют', 'Бер', 'Кві', 'Тра', 'Чер', 'Лип', 'Сер', 'Вер', 'Жов', 'Лис', 'Гру'];

function monthLabel(yyyymm: string): string {
  // "2025-04" → "Кві '25"
  const m = Number(yyyymm.slice(5, 7));
  const yy = yyyymm.slice(2, 4);
  return `${UA_MONTHS[m - 1] || yyyymm} '${yy}`;
}

function isoToYmd(iso: string): number {
  // "2025-04-30" → 20250430
  const [y, m, d] = iso.split('-').map(Number);
  return y * 10000 + m * 100 + d;
}

function isoToYm(iso: string): number {
  // "2025-04-30" → 202504
  const [y, m] = iso.split('-').map(Number);
  return y * 100 + m;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
