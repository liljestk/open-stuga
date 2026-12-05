import type {
  EnergyCostAggregateQuery,
  EnergyCostAggregateRecord,
  PowerCostAggregateQuery,
} from "./types.js";
import { AnalyticsCapacityError } from "../analytics/work-limiter.js";
import { aborted, IncompleteTelemetryHistoryError, RollupsMaterializingError } from "./read-support.js";

type CostAggregateQuery = EnergyCostAggregateQuery | PowerCostAggregateQuery;
type CostAggregateMetric = "energy" | "power";

/**
 * Keep the archive fallback bounded even when SQLite runs in its read-only
 * worker. Longer windows surface archive state and retry after reconciliation.
 */
export const LOCAL_COST_FALLBACK_MAX_WINDOW_MS = 72 * 3_600_000;

/** The local worker's cost aggregation; ClimateDatabase always provides it. */
interface LocalCostAggregateReader {
  costAggregateAsync(metric: CostAggregateMetric, query: CostAggregateQuery): Promise<EnergyCostAggregateRecord>;
}

interface ArchiveCostAggregateReader {
  energyCostAggregate?(query: EnergyCostAggregateQuery): Promise<EnergyCostAggregateRecord>;
  powerCostAggregate?(query: PowerCostAggregateQuery): Promise<EnergyCostAggregateRecord>;
}

function windowWithinLocalFallback(query: CostAggregateQuery): boolean {
  const windowMs = Date.parse(query.to) - Date.parse(query.from);
  return Number.isFinite(windowMs) && windowMs <= LOCAL_COST_FALLBACK_MAX_WINDOW_MS;
}

function scopedCost(result: EnergyCostAggregateRecord, query: CostAggregateQuery): EnergyCostAggregateRecord {
  if (query.dataMode !== undefined && result.dataMode !== query.dataMode) {
    throw new Error("Cost aggregation did not return the requested verified data mode");
  }
  return result;
}

export async function readCostAggregate(input: {
  query: CostAggregateQuery;
  metric: CostAggregateMetric;
  local: LocalCostAggregateReader;
  archive: ArchiveCostAggregateReader | null;
  archivePhase: string;
  localHistoryComplete: boolean;
  requestReconciliation: () => void;
}): Promise<EnergyCostAggregateRecord> {
  const cancellation = aborted(input.query.signal);
  if (cancellation) throw cancellation;
  const localRead = async () => scopedCost(await input.local.costAggregateAsync(input.metric, input.query), input.query);
  const archiveRead = input.metric === "energy"
    ? input.archive?.energyCostAggregate
    : input.archive?.powerCostAggregate;
  if (!input.archive || !archiveRead) {
    if (!input.localHistoryComplete) throw new IncompleteTelemetryHistoryError("not-configured");
    return { ...await localRead(), archiveState: "local-only" };
  }
  const localFallbackReady = input.localHistoryComplete && windowWithinLocalFallback(input.query);
  // A synchronizing archive still has a consistent committed prefix. Use it
  // without merging the SQLite tail, and expose the result as pending.
  const archiveIsSynchronizing = input.archivePhase === "syncing";
  if (input.archivePhase !== "ready" && !archiveIsSynchronizing) {
    input.requestReconciliation();
    if (!localFallbackReady) {
      throw new IncompleteTelemetryHistoryError("not-ready");
    }
    return { ...await localRead(), archiveState: "pending" };
  }
  try {
    return {
      ...scopedCost(await archiveRead.call(input.archive, input.query), input.query),
      archiveState: archiveIsSynchronizing ? "pending" : "archived",
    };
  } catch (error) {
    const afterFailureCancellation = aborted(input.query.signal);
    if (afterFailureCancellation) throw afterFailureCancellation;
    // Materializing rollups and shed load resolve on their own; waking
    // archive reconciliation for them would only add work to a busy host.
    const retryable = error instanceof RollupsMaterializingError
      || error instanceof AnalyticsCapacityError;
    if (!retryable) input.requestReconciliation();
    if (localFallbackReady) {
      return { ...await localRead(), archiveState: "pending" };
    }
    if (retryable) throw error;
    throw new IncompleteTelemetryHistoryError("failed");
  }
}
