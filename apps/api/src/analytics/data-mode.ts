import type { DataMode } from "@climate-twin/contracts";
import { HttpError } from "../http-error.js";

export function requireAnalyticsDataMode(database: { isRealDataMode(): boolean }, dataMode: DataMode): void {
  const activeMode = database.isRealDataMode() ? "live" : "demo";
  if (dataMode !== activeMode) {
    throw new HttpError(409, "ANALYTICS_DATA_MODE_MISMATCH",
      `This local database is in ${activeMode} mode; cross-mode analytics queries are not allowed`);
  }
}

export function requireScopedAnalyticsDataMode(database: { isRealDataMode(): boolean }, dataMode?: DataMode): void {
  if (dataMode !== undefined) requireAnalyticsDataMode(database, dataMode);
}

export function withAnalyticsDataMode(dataMode?: DataMode): { dataMode?: DataMode } {
  return dataMode === undefined ? {} : { dataMode };
}
