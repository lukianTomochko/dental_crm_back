// =====================================================================
// ANALYTICS DTOs
// =====================================================================
// The shape returned by `GET /analytics/dashboard`. Frozen here so
// frontend and backend can't drift; the React side imports the
// equivalent shape via JSDoc.
// =====================================================================

export type AnalyticsPeriod = '30d' | '90d' | '6m' | '12m' | 'ytd';

export interface KpiBlock {
  totalRevenue: number;
  totalCosts: number;
  netProfit: number;
  newPatients: number;
}

export interface MonthlyPoint {
  /** ISO-ish key, e.g. "2025-04". Useful for sorting client-side. */
  monthKey: string;
  /** Short localized label for the X axis, e.g. "Кві". */
  monthLabel: string;
  revenue: number;
  costs: number;
}

export interface ClinicCancellationSlice {
  clinicId: number;
  clinicName: string;
  total: number;
  average: number;
  count: number;
}

export interface FinancialIndicator {
  monthKey: string;
  monthLabel: string;
  clinicId: number | null;
  clinicName: string;
  revenue: number;
  costs: number;
  /** (revenue - costs) / revenue, percent. `null` when revenue == 0. */
  margin: number | null;
}

export interface CostAnomaly {
  categoryId: number;
  categoryName: string;
  growthRate: number; // decimal (0.42 = +42%)
  monthlySpend: number;
}

export interface DashboardPayload {
  period: AnalyticsPeriod;
  clinicId: number | null;
  generatedAt: string;
  kpis: KpiBlock;
  monthly: MonthlyPoint[];
  cancellationsByClinic: ClinicCancellationSlice[];
  financialIndicators: FinancialIndicator[];
  costAnomalies: CostAnomaly[];
  /** Per-section status so partial DWH outage doesn't break the UI. */
  health: {
    oltp: 'ok' | 'error';
    dwh: 'ok' | 'error';
    notes?: string[];
  };
}

// =====================================================================
// NEW: filter-driven, two-dashboard analytics
// =====================================================================
// Architectural note
// ------------------
// All metrics here (CancellationImpact, RelativeIdleScore,
// CategoryGrowthRate, CategoryShareInClinicBudget) are non-additive
// or semi-additive. Frontend filtering would aggregate AFTER summary,
// producing wrong values. Filters MUST be pushed to the WHERE clause
// before SUM/AVG/COUNT runs. The filter DTO below is the contract.
// =====================================================================

export type Granularity = 'day' | 'week' | 'month' | 'year';

export interface AnalyticsFilters {
  /** ISO date string (yyyy-mm-dd). Inclusive lower bound. */
  startDate?: string | null;
  /** ISO date string (yyyy-mm-dd). EXCLUSIVE upper bound. */
  endDate?: string | null;
  granularity?: Granularity;

  // Common dimensional filters. Every aggregation that has the
  // dimension applies the matching filter; queries that don't, ignore it.
  clinicId?: number | null;
  cityId?: number | null;
  materialCategoryId?: number | null;

  /**
   * Dashboard A only. Same shape as `procedureCategoryName` —
   * `Dim_Doctor` carries the specialization as a string column
   * (`DoctorSpecializationName`) only, no FK / surrogate id.
   */
  doctorSpecializationName?: string | null;

  /**
   * Dashboard A only. The DWH does NOT have a `ProcedureCategoryId`
   * column anywhere — `Dim_Procedure` carries the category as a
   * `ProcedureCategoryName` (NVARCHAR) only. So the FE passes the
   * NAME (e.g. "Терапія"), and we filter via the dim's text column.
   * Lookup options come from OLTP `ProcedureCategories` and we send
   * `option.name` as the value (instead of `option.id`).
   */
  procedureCategoryName?: string | null;
}

// ---- Dashboard A: Premium Cancellations (Fact 1) ----

export interface CancellationsKpis {
  totalCancellations: number;
  avgCancellationImpact: number;
  avgIdleScore: number;
  affectedClinics: number;
}

export interface TopProcedureByCancellation {
  procedureId: number;
  procedureName: string;
  cancellations: number;
}

export interface CancellationTimePoint {
  /** Bucket key sortable lexicographically (e.g. "2025-04", "2025-W17"). */
  bucketKey: string;
  bucketLabel: string;
  cancellations: number;
  avgImpact: number;
}

export interface CancellationsDashboardPayload {
  filters: AnalyticsFilters;
  generatedAt: string;
  kpis: CancellationsKpis;
  byClinic: ClinicCancellationSlice[];
  topProcedures: TopProcedureByCancellation[];
  timeSeries: CancellationTimePoint[];
  health: { dwh: 'ok' | 'error'; notes?: string[] };
}

// ---- Dashboard B: Supply Logistics & Budgets (Fact 2) ----

export interface SupplyKpis {
  totalSpend: number;
  avgGrowthRate: number;
  trackedCategories: number;
  trackedClinics: number;
}

export interface SpendByCategory {
  categoryId: number;
  categoryName: string;
  spend: number;
  growthRate: number;
}

export interface SpendByCity {
  cityId: number;
  cityName: string;
  spend: number;
}

export interface SupplyTimePoint {
  bucketKey: string;
  bucketLabel: string;
  spend: number;
}

export interface SupplyDashboardPayload {
  filters: AnalyticsFilters;
  generatedAt: string;
  kpis: SupplyKpis;
  byCategory: SpendByCategory[];
  byCity: SpendByCity[];
  timeSeries: SupplyTimePoint[];
  anomalies: CostAnomaly[];
  health: { dwh: 'ok' | 'error'; notes?: string[] };
}

// ---- Filter options endpoint ----

export interface FilterOption {
  id: number;
  name: string;
}

export interface FilterOptionsPayload {
  clinics: FilterOption[];
  cities: FilterOption[];
  materialCategories: FilterOption[];
  doctorSpecializations: FilterOption[];
  procedureCategories: FilterOption[];
}
