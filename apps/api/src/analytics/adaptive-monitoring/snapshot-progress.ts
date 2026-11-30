import type { AdaptiveEvidenceEpoch, AdaptiveMonitoringState, AdaptiveStreamReason } from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";
import { HOUR_MS } from "../forecast/models.js";

interface EvidenceStatus {
  through: number | null;
  coverage: number | null;
  state: AdaptiveMonitoringState;
  reason: AdaptiveStreamReason;
}

interface ClimateProgressRow {
  target_hour: number | null;
  reason: string | null;
  calibration_json: string | null;
  available: number;
  artifact_state: string | null;
}

interface ComparisonProgressRow { target_hour: number; paired_hours: number; state: string }

const awaitingEvidence = { through: null, coverage: null, state: "collecting", reason: "awaiting-evidence" } as const;

function climateProgress(row: ClimateProgressRow, through: number): EvidenceStatus {
  const coverage = row.available / 24;
  if (row.target_hour === null) {
    return { ...awaitingEvidence, coverage, reason: row.artifact_state === "rejected" ? "qualification-rejected" : "awaiting-evidence" };
  }
  const evaluated = row.target_hour + HOUR_MS;
  if (through - evaluated > 2 * HOUR_MS || !["calibrated", "frozen-calibration", "insufficient-calibration"].includes(row.reason ?? "")) {
    return { through: evaluated, coverage, state: "stale", reason: "evidence-gap" };
  }
  return row.calibration_json
    ? { through: evaluated, coverage, state: "ready", reason: "current-evidence" }
    : { through: evaluated, coverage, state: "collecting", reason: "calibration-pending" };
}

function comparisonProgress(row: ComparisonProgressRow | undefined, through: number): EvidenceStatus {
  if (!row) return awaitingEvidence;
  const evaluated = row.target_hour + HOUR_MS;
  const coverage = row.paired_hours / 24;
  if (through - evaluated > 2 * HOUR_MS || row.state === "stale") {
    return { through: evaluated, coverage, state: "stale", reason: "evidence-gap" };
  }
  return row.state === "collecting"
    ? { through: evaluated, coverage, state: "collecting", reason: "awaiting-evidence" }
    : { through: evaluated, coverage, state: "ready", reason: "current-evidence" };
}

export function adaptiveEpochProgressLookup(database: ClimateDatabase, through: number) {
  const climate = database.db.prepare(`WITH latest AS (
      SELECT target_hour, reason, calibration_json FROM adaptive_climate_detector_hours
      WHERE epoch_id = $epoch AND target_hour < $through ORDER BY target_hour DESC LIMIT 1
    ), coverage AS (
      SELECT count(value) AS available FROM adaptive_hourly_evidence
      WHERE epoch_id = $epoch AND hour >= $from AND hour < $through
    )
    SELECT latest.*, coverage.available, CASE WHEN latest.target_hour IS NULL THEN (
      SELECT json_extract(report_json, '$.state') FROM adaptive_climate_artifacts
      WHERE epoch_id = $epoch ORDER BY evaluated_through DESC LIMIT 1
    ) END AS artifact_state
    FROM coverage LEFT JOIN latest ON TRUE`);
  const comparison = database.db.prepare(`SELECT target_hour, paired_hours, state FROM adaptive_reference_decisions
    WHERE epoch_id = ? AND target_hour < ? ORDER BY target_hour DESC LIMIT 1`);
  const from = through - 24 * HOUR_MS;
  return (epoch: AdaptiveEvidenceEpoch | null): EvidenceStatus => {
    if (!epoch) return awaitingEvidence;
    return epoch.purpose === "climate"
      ? climateProgress(climate.get({ $epoch: epoch.id, $from: from, $through: through }) as unknown as ClimateProgressRow, through)
      : comparisonProgress(comparison.get(epoch.id, through) as ComparisonProgressRow | undefined, through);
  };
}
