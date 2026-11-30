import type { AdaptiveEvidencePurpose, AdaptiveFindingState } from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";

const EPOCH_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const EPISODE_ID = /^([a-f0-9-]+)\.(higher|lower)$/;

export function adaptiveEpisodeIdParts(id: string): [string, string] | null {
  const match = EPISODE_ID.exec(id);
  return match?.[1] && EPOCH_ID.test(match[1]) ? [match[1], match[2]!] : null;
}

export function adaptiveEpisodeTable(purpose: AdaptiveEvidencePurpose) {
  return purpose === "climate" ? "adaptive_climate_episode_revisions" : "adaptive_reference_episode_revisions";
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
  const table = adaptiveEpisodeTable(purpose);
  database.db.prepare(`INSERT INTO ${table} (epoch_id, direction, revision, state, target_hour, recorded_at)
    VALUES (?, ?, max(
      coalesce((SELECT max(revision) FROM ${table} WHERE epoch_id = ? AND direction = ?), 0),
      coalesce((SELECT last_revision FROM adaptive_retired_episode_revisions WHERE epoch_id = ? AND direction = ?), 0)
    ) + 1, ?, ?, ?)`).run(epochId, direction, epochId, direction, epochId, direction, state, targetHour, recordedAt);
}
