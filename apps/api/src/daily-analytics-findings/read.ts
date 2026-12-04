import type { DailyAnalyticsFindingsResponse } from "@climate-twin/contracts";
import { requireAnalyticsDataMode } from "../analytics/data-mode.js";
import { analyticsMeasurementReadOptions, type AnalyticsMeasurementStorage } from "../analytics/query/measurement-lineage.js";
import { DAILY_ANALYTICS_ALGORITHM_VERSION } from "./findings-model.js";

export async function readDailyAnalyticsFindings(
  storage: AnalyticsMeasurementStorage, houseId: string, signal?: AbortSignal,
): Promise<DailyAnalyticsFindingsResponse> {
  const dataMode = storage.database.isRealDataMode() ? "live" : "demo";
  const { lineage } = await analyticsMeasurementReadOptions(storage, signal);
  requireAnalyticsDataMode(storage.database, dataMode);
  const stored = storage.database.dailyAnalyticsFindings(houseId, dataMode, lineage);
  const snapshot = stored?.snapshot ?? null;
  const staleAlgorithm = snapshot !== null && snapshot.algorithmVersion !== DAILY_ANALYTICS_ALGORITHM_VERSION;
  return {
    snapshot,
    status: {
      state: stored?.lastError ? "failed" : staleAlgorithm ? "stale-algorithm" : snapshot ? "ready" : "pending",
      lastAttemptAt: stored?.lastAttemptAt ?? null,
      lastError: stored?.lastError ?? null,
      ...(staleAlgorithm ? {
        expectedAlgorithmVersion: DAILY_ANALYTICS_ALGORITHM_VERSION,
        actualAlgorithmVersion: snapshot.algorithmVersion,
      } : {}),
    },
  };
}
