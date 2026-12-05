import type { DatabaseSync } from "node:sqlite";
import type { DataMode } from "@climate-twin/contracts";
import { measurementCompatibilityRelation } from "../telemetry/measurement-compatibility.js";
import { MEASUREMENT_MODE_IDENTITY_MARKER } from "./migrations/measurement-mode-identity.js";

export function sqliteMeasurementReadSource(database: DatabaseSync, dataMode?: DataMode): string {
  const relation = "measurement_samples";
  if (dataMode !== undefined || !database.prepare("SELECT 1 FROM metadata WHERE key = ? AND value = '1'")
    .get(MEASUREMENT_MODE_IDENTITY_MARKER)) return relation;
  return measurementCompatibilityRelation(relation, "timestamp");
}
