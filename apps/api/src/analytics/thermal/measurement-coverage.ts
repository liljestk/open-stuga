import type { HybridTelemetryReader } from "../../timeseries/read-facade.js";
import { IncompleteTelemetryHistoryError } from "../../timeseries/read-support.js";
import type { MeasurementCoverageQuery } from "../../timeseries/types.js";

/** Verified fits must not infer the eligible cohort from a truncated catalog. */
export async function thermalMeasurementCoverage(
  reader: HybridTelemetryReader, query: MeasurementCoverageQuery,
) {
  const coverage = await reader.measurementCoverage(query);
  if (query.dataMode !== undefined && !coverage.complete) {
    throw new IncompleteTelemetryHistoryError(coverage.archiveState === "merged" ? "failed" : coverage.archiveState);
  }
  return coverage.records;
}
