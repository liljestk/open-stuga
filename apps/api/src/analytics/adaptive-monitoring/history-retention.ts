import type { AdaptiveEvidencePurpose, AdaptiveFindingState, AdaptiveMetric, DataMode } from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";
import { ClimateDataValidationError } from "../../db/support/validation-errors.js";
import { HOUR_MS } from "../forecast/models.js";
import { adaptiveEpisodeTable } from "./episode-revisions.js";

const DAY_MS = 24 * HOUR_MS;
const HISTORY_RETENTION_MS = 365 * DAY_MS;
const SCAN_BATCH = 32;
const LANES = [
  { table: "adaptive_climate_episode_revisions", kind: "revision" },
  { table: "adaptive_reference_episode_revisions", kind: "revision" },
  { table: "adaptive_climate_artifacts", kind: "artifact", purpose: "climate" },
  { table: "adaptive_reference_artifacts", kind: "artifact", purpose: "sensor-comparison" },
] as const;

type Lane = typeof LANES[number];
type RevisionLane = Extract<Lane, { kind: "revision" }>;
type ArtifactLane = Extract<Lane, { kind: "artifact" }>;
interface Cursor { recorded_at: number; row_id: number }
interface Progress extends Cursor { scan_day: number; complete: number }
interface RevisionRow extends Cursor { epoch_id: string; direction: string; revision: number }
interface ArtifactRow extends Cursor { epoch_id: string; algorithm_version: string; evaluated_through: number }
interface ScopeRow { house_id: string; sensor_id: string; metric: AdaptiveMetric; data_mode: DataMode }

function progress(database: ClimateDatabase, lane: Lane): Progress | undefined {
  return database.db.prepare("SELECT scan_day, recorded_at, row_id, complete FROM adaptive_retention_progress WHERE lane = ?")
    .get(lane.table) as Progress | undefined;
}

export function hasDueAdaptiveRetirement(database: ClimateDatabase, now: number): boolean {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  return LANES.some((lane) => {
    const checkpoint = progress(database, lane);
    return !(checkpoint?.scan_day === day && checkpoint.complete)
      && !!database.db.prepare(`SELECT 1 FROM ${lane.table} WHERE recorded_at < ? LIMIT 1`).get(day - HISTORY_RETENTION_MS);
  });
}

function scan<T extends Cursor>(database: ClimateDatabase, lane: Lane, day: number, columns: string): T[] | null {
  const checkpoint = progress(database, lane);
  if (checkpoint?.scan_day === day && checkpoint.complete) return null;
  const after = checkpoint?.scan_day === day ? checkpoint : { recorded_at: Number.MIN_SAFE_INTEGER, row_id: 0 };
  return database.db.prepare(`SELECT rowid AS row_id, recorded_at, ${columns} FROM ${lane.table}
    WHERE recorded_at < ? AND (recorded_at, rowid) > (?, ?) ORDER BY recorded_at, rowid LIMIT ?`)
    .all(day - HISTORY_RETENTION_MS, after.recorded_at, after.row_id, SCAN_BATCH + 1) as unknown as T[];
}

function saveProgress(database: ClimateDatabase, lane: Lane, day: number, rows: Cursor[]): void {
  const last = rows[Math.min(rows.length, SCAN_BATCH) - 1];
  database.db.prepare(`INSERT INTO adaptive_retention_progress (lane, scan_day, recorded_at, row_id, complete)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(lane) DO UPDATE SET scan_day = excluded.scan_day,
      recorded_at = excluded.recorded_at, row_id = excluded.row_id, complete = excluded.complete`)
    .run(lane.table, day, last?.recorded_at ?? 0, last?.row_id ?? 0, Number(rows.length <= SCAN_BATCH));
}

function retireRevisions(database: ClimateDatabase, lane: RevisionLane, day: number): void {
  const rows = scan<RevisionRow>(database, lane, day, "epoch_id, direction, revision");
  if (!rows) return;
  const latest = database.db.prepare(`SELECT state, revision FROM ${lane.table}
    WHERE epoch_id = ? AND direction = ? ORDER BY revision DESC LIMIT 1`);
  const earlier = database.db.prepare(`SELECT 1 FROM ${lane.table}
    WHERE epoch_id = ? AND direction = ? AND revision < ? LIMIT 1`);
  const preserveRevision = database.db.prepare(`INSERT INTO adaptive_retired_episode_revisions (epoch_id, direction, last_revision)
    VALUES (?, ?, ?) ON CONFLICT(epoch_id, direction) DO UPDATE SET last_revision = max(last_revision, excluded.last_revision)`);
  const remove = database.db.prepare(`DELETE FROM ${lane.table} WHERE rowid = ?`);
  for (const row of rows.slice(0, SCAN_BATCH)) {
    const last = latest.get(row.epoch_id, row.direction) as { state: AdaptiveFindingState; revision: number } | undefined;
    if (last?.state !== "resolved" && last?.state !== "expired") continue;
    // A clock change must not make deletion of the terminal row reveal an older candidate.
    if (last.revision === row.revision && earlier.get(row.epoch_id, row.direction, row.revision)) continue;
    preserveRevision.run(row.epoch_id, row.direction, row.revision);
    remove.run(row.row_id);
  }
  saveProgress(database, lane, day, rows);
}

function currentEpoch(database: ClimateDatabase, epochId: string, purpose: AdaptiveEvidencePurpose): boolean {
  const scope = database.db.prepare(`SELECT house_id, sensor_id, metric, data_mode
    FROM adaptive_evidence_epochs WHERE id = ?`).get(epochId) as ScopeRow | undefined;
  if (!scope) return false;
  try {
    return database.readAdaptiveEvidenceEpoch({
      houseId: scope.house_id, sensorId: scope.sensor_id, metric: scope.metric, dataMode: scope.data_mode, purpose,
    })?.id === epochId;
  } catch (error) {
    if (error instanceof ClimateDataValidationError && ["HOUSE_NOT_FOUND", "ANALYTICS_DATA_MODE_MISMATCH"].includes(error.code)) return false;
    throw error;
  }
}

function retireArtifacts(database: ClimateDatabase, lane: ArtifactLane, day: number): void {
  const rows = scan<ArtifactRow>(database, lane, day, "epoch_id, algorithm_version, evaluated_through");
  if (!rows) return;
  const episodes = adaptiveEpisodeTable(lane.purpose);
  const active = database.db.prepare(`SELECT 1 FROM ${episodes} episode WHERE episode.epoch_id = ?
    AND episode.state IN ('candidate', 'stale') AND episode.revision = (
      SELECT max(latest.revision) FROM ${episodes} latest WHERE latest.epoch_id = episode.epoch_id
        AND latest.direction = episode.direction
    ) LIMIT 1`);
  const climate = database.db.prepare(`SELECT 1 FROM adaptive_climate_predictions
    WHERE epoch_id = ? AND artifact_version = ? AND artifact_cutoff = ? LIMIT 1`);
  const reference = database.db.prepare("SELECT 1 FROM adaptive_reference_decisions WHERE epoch_id = ? LIMIT 1");
  const replacement = database.db.prepare(`SELECT 1 FROM ${lane.table}
    WHERE epoch_id = ? AND algorithm_version = ? AND evaluated_through > ? LIMIT 1`);
  const remove = database.db.prepare(`DELETE FROM ${lane.table} WHERE rowid = ?`);
  for (const row of rows.slice(0, SCAN_BATCH)) {
    if (active.get(row.epoch_id)) continue;
    const key = [row.epoch_id, row.algorithm_version, row.evaluated_through] as const;
    const referenced = lane.purpose === "climate" ? climate.get(...key) : reference.get(row.epoch_id);
    if (referenced || (!replacement.get(...key) && currentEpoch(database, row.epoch_id, lane.purpose))) continue;
    remove.run(row.row_id);
  }
  saveProgress(database, lane, day, rows);
}

/** Bound each maintenance pass and revisit held evidence on the next UTC day. */
export function retireAdaptiveHistory(database: ClimateDatabase, now: number): void {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  database.transaction(() => {
    for (const lane of LANES) {
      if (lane.kind === "revision") retireRevisions(database, lane, day);
      else retireArtifacts(database, lane, day);
    }
  });
}
