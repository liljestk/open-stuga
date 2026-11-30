import type { AdaptiveEvidencePurpose, AdaptiveFindingState, DataMode } from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";
import { AdaptiveStorageCapacityError, adaptiveHomeAtEpisodeLimit } from "./storage-capacity.js";

const EPOCH_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const EPISODE_ID = /^([a-f0-9-]+)\.(higher|lower)$/;

export function adaptiveEpisodeIdParts(id: string): [string, string] | null {
  const match = EPISODE_ID.exec(id);
  return match?.[1] && EPOCH_ID.test(match[1]) ? [match[1], match[2]!] : null;
}

export function adaptiveEpisodeTable(purpose: AdaptiveEvidencePurpose) {
  return purpose === "climate" ? "adaptive_climate_episode_revisions" : "adaptive_reference_episode_revisions";
}

export function hasActiveAdaptiveEpisode(database: ClimateDatabase, options: { epochId: string; purpose: AdaptiveEvidencePurpose }): boolean {
  const table = adaptiveEpisodeTable(options.purpose);
  const latest = database.db.prepare(`SELECT state FROM ${table} WHERE epoch_id = ? AND direction = ? ORDER BY revision DESC LIMIT 1`);
  return ["higher", "lower"].some((direction) => {
    const row = latest.get(options.epochId, direction) as { state: AdaptiveFindingState } | undefined;
    return row?.state === "candidate" || row?.state === "stale";
  });
}

function assertEpisodeCapacity(database: ClimateDatabase, epochId: string, direction: string): void {
  if (database.db.prepare("SELECT 1 FROM adaptive_retained_episodes WHERE epoch_id = ? AND direction = ?").get(epochId, direction)) return;
  const epoch = database.db.prepare("SELECT house_id, data_mode FROM adaptive_evidence_epochs WHERE id = ?")
    .get(epochId) as { house_id: string; data_mode: DataMode } | undefined;
  if (epoch && adaptiveHomeAtEpisodeLimit(database, { houseId: epoch.house_id, dataMode: epoch.data_mode })) {
    throw new AdaptiveStorageCapacityError("Adaptive Home reached its retained episode limit");
  }
}

export function recordAdaptiveEpisodeRevision(database: ClimateDatabase, input: {
  epochId: string;
  purpose: AdaptiveEvidencePurpose;
  direction: "higher" | "lower";
  state: AdaptiveFindingState;
  targetHour: number;
  recordedAt: number;
}): void {
  const { epochId, purpose, direction, state, targetHour, recordedAt } = input;
  database.transaction(() => {
    assertEpisodeCapacity(database, epochId, direction);
    const table = adaptiveEpisodeTable(purpose);
    database.db.prepare(`INSERT INTO ${table} (epoch_id, direction, revision, state, target_hour, recorded_at)
      VALUES (?, ?, max(
        coalesce((SELECT max(revision) FROM ${table} WHERE epoch_id = ? AND direction = ?), 0),
        coalesce((SELECT last_revision FROM adaptive_retired_episode_revisions WHERE epoch_id = ? AND direction = ?), 0)
      ) + 1, ?, ?, ?)`).run(epochId, direction, epochId, direction, epochId, direction, state, targetHour, recordedAt);
  });
}
