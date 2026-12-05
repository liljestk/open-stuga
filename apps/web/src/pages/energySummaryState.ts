import type { HomeEnergySummary } from "@climate-twin/contracts";
import { historyIsPreparing } from "../data/energy/historyPreparation";
import { ApiRequestError } from "../api";

type EnergyScopeIssue = "mode-changed" | "storage-unready";

export function energyUnavailableLabel(issue?: EnergyScopeIssue | null) {
  return issue ? "energy.propertyUnavailable" : "energy.summaryUnavailable";
}

export function energyScopeIssue(...queries: ReadonlyArray<{ error: unknown }>): EnergyScopeIssue | null {
  const codes = queries.map(({ error }) => error instanceof ApiRequestError ? error.code : null);
  if (codes.includes("ANALYTICS_DATA_MODE_MISMATCH")) return "mode-changed";
  if (codes.includes("ANALYTICS_VERIFIED_STORAGE_UNREADY")) return "storage-unready";
  return null;
}

export function energyQueryResult<T>(
  query: { data?: T | undefined; error: unknown } | undefined, blocking?: EnergyScopeIssue | null,
): T | null {
  return query && !blocking && !energyScopeIssue(query) ? query.data ?? null : null;
}

interface SummaryQueryStatus {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data?: HomeEnergySummary | undefined;
}

/**
 * Loading and unavailable history must never be described as zero usage. A
 * failed or still-preparing refresh keeps the summary already shown.
 */
export function energySummaryState(summary: HomeEnergySummary | null, pending: boolean, error: boolean) {
  if ((error && !summary) || (summary?.failedSourceCount ?? 0) > 0) return "unavailable";
  if (pending && !summary) return "loading";
  if (!summary || summary.consumptionKwh === null) return "empty";
  if (!summary.complete) return "partial";
  return "ready";
}

/**
 * Whether a summary query is still producing its first answer or has failed
 * without one. A refresh that is preparing or fails keeps the summary shown.
 */
export function summaryRefreshState(query: SummaryQueryStatus, blocking?: EnergyScopeIssue | null) {
  if (blocking) return { busy: false, failed: true };
  const preparing = historyIsPreparing(query.error);
  const hasResult = energyQueryResult(query) !== null;
  return {
    busy: query.isPending || (preparing && !hasResult),
    failed: query.isError && !preparing && !hasResult,
  };
}

/** The display state of one summary query; a disabled query is neither loading nor failed. */
export function summaryQueryState(query: SummaryQueryStatus | undefined, summary: HomeEnergySummary | null, blocking?: EnergyScopeIssue | null) {
  if (!query) return energySummaryState(summary, false, false);
  const refresh = summaryRefreshState(query, blocking);
  return energySummaryState(summary, refresh.busy, refresh.failed);
}
