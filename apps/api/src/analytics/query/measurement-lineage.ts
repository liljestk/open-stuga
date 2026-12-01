import type { AppConfig } from "../../config.js";
import type { ClimateDatabase } from "../../db.js";
import { assertPreparedMeasurementModeIdentity } from "../../db/migrations/measurement-mode-identity.js";
import { HttpError } from "../../http-error.js";
import type { TimeseriesStore } from "../../timeseries/store.js";

export interface AnalyticsMeasurementStorage {
  config: Pick<AppConfig, "analyticsMeasurementLineage">;
  database: ClimateDatabase;
  timeseries: Pick<TimeseriesStore, "hasPreparedMeasurementIdentity"> | null;
}

export async function analyticsMeasurementReadOptions(storage: AnalyticsMeasurementStorage, signal?: AbortSignal): Promise<{ lineage?: "verified" }> {
  if (storage.config.analyticsMeasurementLineage !== "verified") return {};
  signal?.throwIfAborted();
  try {
    assertPreparedMeasurementModeIdentity(storage.database.db);
    if (!storage.timeseries || await storage.timeseries.hasPreparedMeasurementIdentity(signal ? { signal } : {})) {
      signal?.throwIfAborted();
      return { lineage: "verified" };
    }
  } catch {
    signal?.throwIfAborted();
  }
  throw new HttpError(503, "ANALYTICS_VERIFIED_STORAGE_UNREADY",
    "Verified Analytics storage is unavailable. Check the staging storage preparation and archive connection, then refresh.");
}
