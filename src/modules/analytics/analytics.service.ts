import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../core/prisma/prisma.service';
import { DwhPrismaService } from '../../core/prisma/dwh-prisma.service';
import {
  AnalyticsPeriod,
  ClinicCancellationSlice,
  CostAnomaly,
  DashboardPayload,
  FinancialIndicator,
  KpiBlock,
  MonthlyPoint,
} from './analytics.types';

/**
 * =====================================================================
 * ANALYTICS SERVICE
 * =====================================================================
 * Single entry point used by the dashboard. Aggregates from BOTH:
 *   - PrismaService (OLTP)  → revenue, new patient counts (typed ORM)
 *   - DwhPrismaService (DWH) → costs, cancellation impact, anomalies
 *                              via $queryRaw against the star schema
 *
 * Each DWH section is wrapped in its own try/catch so a single
 * unavailable Fact_/Dim_ table degrades gracefully — the dashboard
 * still renders KPIs from OLTP and the unavailable charts show
 * "немає даних" rather than the whole page erroring out.
 * =====================================================================
 */
@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dwh: DwhPrismaService,
  ) {}

  // ===================================================================
  //  PUBLIC ENTRY POINT
  // ===================================================================
  async getDashboardMetrics(
    period: AnalyticsPeriod = '12m',
    clinicId: number | null = null,
  ): Promise<DashboardPayload> {
    const range = resolvePeriodRange(period);
    const notes: string[] = [];
    let oltpHealth: 'ok' | 'error' = 'ok';
    let dwhHealth: 'ok' | 'error' = 'ok';

    // Run all six aggregations in parallel — total dashboard latency
    // is dominated by the slowest query, not the sum.
    const [
      revenueAgg,
      newPatientsCount,
      monthlyRevenueRows,
      // ── DWH ─────────────────────────────────────────────────────
      totalCostsRow,
      monthlyCostsRows,
      cancellationsByClinicRows,
      anomaliesRows,
    ] = await Promise.all([
      this.safeOltp(() => this.totalRevenue(range, clinicId), notes, 'totalRevenue').catch(
        () => ((oltpHealth = 'error'), 0),
      ),
      this.safeOltp(() => this.newPatients(range), notes, 'newPatients').catch(
        () => ((oltpHealth = 'error'), 0),
      ),
      this.safeOltp(() => this.monthlyRevenue(range, clinicId), notes, 'monthlyRevenue').catch(
        () => ((oltpHealth = 'error'), [] as RawMonthlyRevenue[]),
      ),
      this.safeDwh(() => this.totalCosts(range, clinicId), notes, 'totalCosts').catch(
        () => ((dwhHealth = 'error'), 0),
      ),
      this.safeDwh(() => this.monthlyCosts(range, clinicId), notes, 'monthlyCosts').catch(
        () => ((dwhHealth = 'error'), [] as RawMonthlyCosts[]),
      ),
      this.safeDwh(() => this.cancellationsByClinic(range, clinicId), notes, 'cancellations').catch(
        () => ((dwhHealth = 'error'), [] as ClinicCancellationSlice[]),
      ),
      this.safeDwh(() => this.costAnomalies(range, 3), notes, 'anomalies').catch(
        () => ((dwhHealth = 'error'), [] as CostAnomaly[]),
      ),
    ]);

    // ── 1. KPIs ──────────────────────────────────────────────────
    const kpis: KpiBlock = {
      totalRevenue: round2(revenueAgg as number),
      totalCosts: round2(totalCostsRow as number),
      newPatients: newPatientsCount as number,
      netProfit: round2((revenueAgg as number) - (totalCostsRow as number)),
    };

    // ── 3. Hybrid monthly merge ─────────────────────────────────
    const monthly = mergeMonthly(
      monthlyRevenueRows as RawMonthlyRevenue[],
      monthlyCostsRows as RawMonthlyCosts[],
      range,
    );

    // ── Bottom-row financial indicators table.
    // Reuses the merged monthly array; clinic dimension comes from
    // the cost rows when available (DWH already groups by clinic).
    const financialIndicators: FinancialIndicator[] = monthly.map((m) => ({
      monthKey: m.monthKey,
      monthLabel: m.monthLabel,
      clinicId: clinicId,
      clinicName: clinicId ? `Клініка #${clinicId}` : 'Усі клініки',
      revenue: m.revenue,
      costs: m.costs,
      margin:
        m.revenue > 0 ? round2(((m.revenue - m.costs) / m.revenue) * 100) : null,
    }));

    return {
      period,
      clinicId,
      generatedAt: new Date().toISOString(),
      kpis,
      monthly,
      cancellationsByClinic: cancellationsByClinicRows as ClinicCancellationSlice[],
      financialIndicators,
      costAnomalies: anomaliesRows as CostAnomaly[],
      health: { oltp: oltpHealth, dwh: dwhHealth, notes: notes.length ? notes : undefined },
    };
  }

  // ===================================================================
  //  OLTP AGGREGATIONS  (typed Prisma ORM)
  // ===================================================================

  /** Sum of paid invoices in [from, to). */
  private async totalRevenue(range: PeriodRange, clinicId: number | null): Promise<number> {
    // The OLTP schema doesn't carry ClinicID directly on Invoices —
    // the chain is `Invoices → Appointments → BookingsOfAppointments
    // → ProcedureBookings → DoctorProcedures → Doctors → Rooms.ClinicID`.
    // For "all clinics" we just `aggregate` the date-bound slice; for
    // a specific clinic we drop down to a `findMany` with a relation
    // filter — slightly heavier but only runs when the user picks a
    // single clinic from the header dropdown.
    if (clinicId == null) {
      const agg = await this.prisma.invoices.aggregate({
        _sum: { InvoiceAmount: true },
        where: {
          PaymentDateTime: { gte: range.from, lt: range.to },
        },
      });
      return Number(agg._sum.InvoiceAmount || 0);
    }

    const rows = await this.prisma.invoices.findMany({
      where: {
        PaymentDateTime: { gte: range.from, lt: range.to },
        Appointments: {
          BookingsOfAppointments: {
            some: {
              ProcedureBookings: {
                DoctorProcedures: {
                  Doctors: { Rooms: { ClinicID: clinicId } },
                },
              },
            },
          },
        },
      },
      select: { InvoiceAmount: true },
    });
    return rows.reduce((s, r) => s + Number(r.InvoiceAmount || 0), 0);
  }

  /** Count of patients first registered in the window. */
  private async newPatients(range: PeriodRange): Promise<number> {
    return this.prisma.patients.count({
      where: { CreateDatetime: { gte: range.from, lt: range.to } },
    });
  }

  /** Per-month revenue series. Uses raw SQL (T-SQL) on OLTP to avoid
   *  pulling every invoice row into Node just to bucket by month. */
  private async monthlyRevenue(
    range: PeriodRange,
    clinicId: number | null,
  ): Promise<RawMonthlyRevenue[]> {
    if (clinicId == null) {
      return this.prisma.$queryRaw<RawMonthlyRevenue[]>`
        SELECT
          FORMAT(PaymentDateTime, 'yyyy-MM')             AS monthKey,
          SUM(CAST(InvoiceAmount AS DECIMAL(18, 2)))     AS revenue
        FROM Invoices
        WHERE PaymentDateTime >= ${range.from}
          AND PaymentDateTime <  ${range.to}
        GROUP BY FORMAT(PaymentDateTime, 'yyyy-MM')
        ORDER BY monthKey
      `;
    }
    // Clinic-scoped variant — same shape, one extra JOIN chain.
    return this.prisma.$queryRaw<RawMonthlyRevenue[]>`
      SELECT
        FORMAT(i.PaymentDateTime, 'yyyy-MM')              AS monthKey,
        SUM(CAST(i.InvoiceAmount AS DECIMAL(18, 2)))      AS revenue
      FROM Invoices i
      INNER JOIN Appointments              a   ON a.AppointmentID         = i.AppointmentID
      INNER JOIN BookingsOfAppointments    boa ON boa.AppointmentID       = a.AppointmentID
      INNER JOIN ProcedureBookings         pb  ON pb.ProcedureBookingID   = boa.ProcedureBookingsID
      INNER JOIN DoctorProcedures          dp  ON dp.DoctorProcedureID    = pb.DoctorProcedureID
      INNER JOIN Doctors                   d   ON d.DoctorID              = dp.DoctorID
      INNER JOIN Rooms                     r   ON r.RoomID                = d.RoomID
      WHERE i.PaymentDateTime >= ${range.from}
        AND i.PaymentDateTime <  ${range.to}
        AND r.ClinicID = ${clinicId}
      GROUP BY FORMAT(i.PaymentDateTime, 'yyyy-MM')
      ORDER BY monthKey
    `;
  }

  // ===================================================================
  //  DWH AGGREGATIONS  (raw T-SQL against the star schema)
  // ===================================================================

  /**
   * SUM of `CategoryMonthlySpend` over the period.
   *
   * Schema notes (matching the actual DWH, not what we hallucinated):
   *   - `Dim_MonthSnapshot` has NO `MonthDate` column — only
   *     `SnapshotYear` (INT) and `SnapshotMonth` (INT 1–12). We bound
   *     the period using a single `(SnapshotYear*100 + SnapshotMonth)`
   *     integer comparison so the query stays sargable on a covering
   *     index (no per-row date conversion).
   *   - Column casing follows the user's schema exactly: `ClinicId`,
   *     `MonthSnapshotId` (lowercase 'd'). SQL Server identifiers are
   *     case-insensitive but consistent casing makes the schema
   *     drift obvious if anyone runs the queries in SSMS.
   */
  private async totalCosts(range: PeriodRange, clinicId: number | null): Promise<number> {
    const clinicFilter = clinicId
      ? Prisma.sql`AND f.ClinicId = ${clinicId}`
      : Prisma.empty;

    const rows = await this.dwh.$queryRaw<{ total: number | null }[]>(Prisma.sql`
      SELECT SUM(CAST(f.CategoryMonthlySpend AS DECIMAL(18, 2))) AS total
      FROM PeriodicFact_MonthlySupplyDeliveries f
      INNER JOIN Dim_MonthSnapshot d ON d.MonthSnapshotId = f.MonthSnapshotId
      WHERE (d.SnapshotYear * 100 + d.SnapshotMonth) >= ${range.fromYm}
        AND (d.SnapshotYear * 100 + d.SnapshotMonth) <  ${range.toYm}
        ${clinicFilter}
    `);
    return Number(rows[0]?.total || 0);
  }

  /**
   * Per-month cost series.
   *
   * Returns `monthKey` as `'yyyy-MM'` so the FE merge function
   * (`mergeMonthly`) can pair it 1:1 with the OLTP revenue rows that
   * are bucketed via `FORMAT(PaymentDateTime, 'yyyy-MM')`.
   * Composed in T-SQL with `RIGHT('0' + CAST(...), 2)` because
   * `FORMAT()` here would lose us index seeks for very little gain.
   */
  private async monthlyCosts(
    range: PeriodRange,
    clinicId: number | null,
  ): Promise<RawMonthlyCosts[]> {
    const clinicFilter = clinicId
      ? Prisma.sql`AND f.ClinicId = ${clinicId}`
      : Prisma.empty;

    return this.dwh.$queryRaw<RawMonthlyCosts[]>(Prisma.sql`
      SELECT
        CAST(d.SnapshotYear AS VARCHAR(4)) + '-'
          + RIGHT('0' + CAST(d.SnapshotMonth AS VARCHAR(2)), 2)        AS monthKey,
        SUM(CAST(f.CategoryMonthlySpend AS DECIMAL(18, 2)))            AS costs
      FROM PeriodicFact_MonthlySupplyDeliveries f
      INNER JOIN Dim_MonthSnapshot d ON d.MonthSnapshotId = f.MonthSnapshotId
      WHERE (d.SnapshotYear * 100 + d.SnapshotMonth) >= ${range.fromYm}
        AND (d.SnapshotYear * 100 + d.SnapshotMonth) <  ${range.toYm}
        ${clinicFilter}
      GROUP BY d.SnapshotYear, d.SnapshotMonth
      ORDER BY d.SnapshotYear, d.SnapshotMonth
    `);
  }

  /**
   * Donut chart: cancellation EVENT distribution by clinic.
   *
   * Bug history (kept here as a tombstone so we don't repeat it):
   *   - The previous version used `SUM(f.CancellationImpact)` for the
   *     donut value. `CancellationImpact` is a per-row RATIO/percent
   *     metric, NOT an additive amount, so summing it produced
   *     nonsensical totals (e.g. 9 000+ for a clinic that only had
   *     a few hundred cancellations). The correct metric for "how
   *     many cancellations happened at clinic X" is a row count.
   *
   * Schema notes:
   *   - `TransactionFact_CancelledPremiumBookings` has NO date
   *     column \u2014 the calendar dimension is reached via the FK
   *     `ProcedureBookingDateId \u2192 Dim_Date.DateId`. The WHERE uses
   *     `(DateYear*10000 + DateMonth*100 + DateDay)` so the filter
   *     stays sargable on a single integer expression.
   *   - `COUNT(...)` on SQL Server returns BIGINT, which Prisma
   *     surfaces as a JavaScript `bigint`. JSON.stringify(bigint)
   *     throws \u2014 we coerce to `Number` in the mapper before the
   *     payload leaves the service.
   *   - `AVG(CancellationImpact)` IS still meaningful (avg per-event
   *     impact), so we keep it as a secondary KPI \u2014 just not as
   *     the donut's main value.
   */
  private async cancellationsByClinic(
    range: PeriodRange,
    clinicId: number | null,
  ): Promise<ClinicCancellationSlice[]> {
    const clinicFilter = clinicId
      ? Prisma.sql`AND c.ClinicId = ${clinicId}`
      : Prisma.empty;

    // `count` is typed as `bigint` because COUNT() returns BIGINT
    // on SQL Server. We convert to plain `number` in the mapper.
    const rows = await this.dwh.$queryRaw<
      {
        clinicId: number;
        clinicName: string;
        count: bigint;
        average: number | null;
      }[]
    >(Prisma.sql`
      SELECT
        c.ClinicId                                                  AS clinicId,
        c.ClinicName                                                AS clinicName,
        COUNT(f.FactCancelledBookingId)                             AS count,
        AVG(CAST(f.CancellationImpact AS DECIMAL(18, 4)))           AS average
      FROM TransactionFact_CancelledPremiumBookings f
      INNER JOIN Dim_Clinic c ON c.ClinicId = f.ClinicId
      INNER JOIN Dim_Date   dt ON dt.DateId  = f.ProcedureBookingDateId
      WHERE (dt.DateYear * 10000 + dt.DateMonth * 100 + dt.DateDay) >= ${range.fromYmd}
        AND (dt.DateYear * 10000 + dt.DateMonth * 100 + dt.DateDay) <  ${range.toYmd}
        ${clinicFilter}
      GROUP BY c.ClinicId, c.ClinicName
      ORDER BY count DESC
    `);

    // `total` keeps its name in the DTO so the FE Recharts <Pie>
    // (`dataKey="total"`) doesn't need to change \u2014 but its
    // meaning is now "number of cancellation events", which is
    // what the donut should have been showing all along.
    return rows.map((r) => ({
      clinicId: Number(r.clinicId),
      clinicName: r.clinicName,
      total: Number(r.count || 0),
      average: round2(Number(r.average || 0)),
      count: Number(r.count || 0),
    }));
  }

  /**
   * Top-N material categories by `CategoryGrowthRate`.
   *
   * Schema notes:
   *   - `PeriodicFact_MonthlySupplyDeliveries` does NOT carry a
   *     `CategoryName` column — only the FK `MaterialCategoryId`.
   *     The label lives on `Dim_MaterialCategory.MaterialCategoryName`.
   *   - We pick the LATEST snapshot per category via
   *     `ROW_NUMBER() OVER (PARTITION BY MaterialCategoryId
   *                         ORDER BY SnapshotYear DESC, SnapshotMonth DESC)`,
   *     then take the `TOP (N)` rows by growth rate. This is the
   *     canonical "latest snapshot" pattern when there's no single
   *     monotonic date column.
   */
  private async costAnomalies(
    range: PeriodRange,
    topN: number,
  ): Promise<CostAnomaly[]> {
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
        WHERE (d.SnapshotYear * 100 + d.SnapshotMonth) >= ${range.fromYm}
          AND (d.SnapshotYear * 100 + d.SnapshotMonth) <  ${range.toYm}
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
  //  Helpers
  // ===================================================================
  private async safeOltp<T>(fn: () => Promise<T>, notes: string[], tag: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.logger.error(`OLTP[${tag}] failed: ${(err as Error).message}`);
      notes.push(`OLTP query "${tag}" недоступний`);
      throw err;
    }
  }

  private async safeDwh<T>(fn: () => Promise<T>, notes: string[], tag: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.logger.warn(`DWH[${tag}] failed: ${(err as Error).message}`);
      notes.push(`DWH query "${tag}" недоступний`);
      throw err;
    }
  }
}

// =====================================================================
//  Internal types & helpers (file-local)
// =====================================================================
type RawMonthlyRevenue = { monthKey: string; revenue: number | null };
type RawMonthlyCosts = { monthKey: string; costs: number | null };

interface PeriodRange {
  from: Date;
  to: Date;
  monthsBack: number;
  /**
   * Inclusive lower / exclusive upper bound encoded as
   * `year * 100 + month` for `Dim_MonthSnapshot` filtering. E.g.
   * April 2025 → `202504`. Lets the DWH WHERE clauses do an integer
   * comparison instead of constructing dates from year/month parts.
   */
  fromYm: number;
  toYm: number;
  /**
   * Same idea, but at day granularity for `Dim_Date` joins on the
   * cancellations fact. `year * 10000 + month * 100 + day`.
   */
  fromYmd: number;
  toYmd: number;
}

function resolvePeriodRange(period: AnalyticsPeriod): PeriodRange {
  const now = new Date();
  const to = new Date(now.getFullYear(), now.getMonth() + 1, 1); // start of next month
  let from: Date;
  let monthsBack: number;

  switch (period) {
    case '30d':
      from = new Date(now);
      from.setDate(from.getDate() - 30);
      monthsBack = 2;
      break;
    case '90d':
      from = new Date(now);
      from.setDate(from.getDate() - 90);
      monthsBack = 4;
      break;
    case '6m':
      from = new Date(now.getFullYear(), now.getMonth() - 5, 1);
      monthsBack = 6;
      break;
    case 'ytd':
      from = new Date(now.getFullYear(), 0, 1);
      monthsBack = now.getMonth() + 1;
      break;
    case '12m':
    default:
      from = new Date(now.getFullYear(), now.getMonth() - 11, 1);
      monthsBack = 12;
      break;
  }

  // Encode date bounds as integers for sargable DWH filtering —
  // see the doc on `PeriodRange` for the rationale. The lower
  // bound is taken from the START of `from`'s month so a 30-day
  // window that crosses a month boundary still includes both
  // months' snapshots.
  const fromYm = from.getFullYear() * 100 + (from.getMonth() + 1);
  const toYm = to.getFullYear() * 100 + (to.getMonth() + 1);
  const fromYmd =
    from.getFullYear() * 10000 + (from.getMonth() + 1) * 100 + from.getDate();
  const toYmd =
    to.getFullYear() * 10000 + (to.getMonth() + 1) * 100 + to.getDate();

  return { from, to, monthsBack, fromYm, toYm, fromYmd, toYmd };
}

const UA_MONTHS = ['Січ', 'Лют', 'Бер', 'Кві', 'Тра', 'Чер', 'Лип', 'Сер', 'Вер', 'Жов', 'Лис', 'Гру'];

/**
 * Merge OLTP revenue rows + DWH cost rows into a single dense
 * monthly series, even when one of them is missing months. We
 * pre-seed the array with every month in the range so the chart
 * shows continuous bars (zero-revenue + zero-cost months render
 * cleanly instead of disappearing).
 */
function mergeMonthly(
  revenueRows: RawMonthlyRevenue[],
  costRows: RawMonthlyCosts[],
  range: PeriodRange,
): MonthlyPoint[] {
  const map = new Map<string, MonthlyPoint>();

  // Seed with every month in the range.
  const seed = new Date(range.from.getFullYear(), range.from.getMonth(), 1);
  for (let i = 0; i < range.monthsBack; i++) {
    const d = new Date(seed.getFullYear(), seed.getMonth() + i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    map.set(key, {
      monthKey: key,
      monthLabel: UA_MONTHS[d.getMonth()],
      revenue: 0,
      costs: 0,
    });
  }

  for (const r of revenueRows) {
    const m = map.get(r.monthKey);
    if (m) m.revenue = round2(Number(r.revenue || 0));
  }
  for (const r of costRows) {
    const m = map.get(r.monthKey);
    if (m) m.costs = round2(Number(r.costs || 0));
  }

  return Array.from(map.values()).sort((a, b) =>
    a.monthKey < b.monthKey ? -1 : 1,
  );
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
