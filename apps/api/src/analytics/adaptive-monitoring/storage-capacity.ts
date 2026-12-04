import type { StatementSync } from "node:sqlite";
import type { AdaptiveEvidencePurpose, AdaptiveEvidenceScope, AdaptiveSettingsScope } from "@climate-twin/contracts";
import type { ClimateDatabase } from "../../db.js";

export const ADAPTIVE_HOME_EPISODE_LIMIT = 10_000;
export const ADAPTIVE_STREAM_ARTIFACT_LIMIT = 128;

export class AdaptiveStorageCapacityError extends Error {}

export function adaptiveHomeAtEpisodeLimit(database: ClimateDatabase, { houseId, dataMode }: AdaptiveSettingsScope): boolean {
  return database.db.prepare(`SELECT 1 FROM adaptive_retained_episodes WHERE house_id = ? AND data_mode = ?
    LIMIT 1 OFFSET ?`).get(houseId, dataMode, ADAPTIVE_HOME_EPISODE_LIMIT - 1) !== undefined;
}

function artifactLimitStatement(database: ClimateDatabase, purpose: AdaptiveEvidencePurpose): StatementSync {
  const artifacts = purpose === "climate" ? "adaptive_climate_artifacts" : "adaptive_reference_artifacts";
  return database.db.prepare(`SELECT 1 FROM adaptive_evidence_epochs epoch JOIN ${artifacts} artifact ON artifact.epoch_id = epoch.id
    WHERE epoch.house_id = ? AND epoch.data_mode = ? AND epoch.sensor_id = ? AND epoch.metric = ? AND epoch.purpose = ?
    LIMIT 1 OFFSET ?`);
}

function streamAtLimit(statement: StatementSync, { houseId, dataMode, sensorId, metric, purpose }: AdaptiveEvidenceScope): boolean {
  return statement.get(houseId, dataMode, sensorId, metric, purpose, ADAPTIVE_STREAM_ARTIFACT_LIMIT - 1) !== undefined;
}

export function adaptiveStreamAtArtifactLimit(database: ClimateDatabase, scope: AdaptiveEvidenceScope): boolean {
  return streamAtLimit(artifactLimitStatement(database, scope.purpose), scope);
}

export function adaptiveStreamArtifactLimitLookup(database: ClimateDatabase) {
  const statements = new Map<AdaptiveEvidencePurpose, StatementSync>();
  return (scope: AdaptiveEvidenceScope) => {
    let statement = statements.get(scope.purpose);
    if (!statement) {
      statement = artifactLimitStatement(database, scope.purpose);
      statements.set(scope.purpose, statement);
    }
    return streamAtLimit(statement, scope);
  };
}

export function adaptiveStorageLimited(database: ClimateDatabase, scope: AdaptiveEvidenceScope): boolean {
  return adaptiveHomeAtEpisodeLimit(database, scope) || adaptiveStreamAtArtifactLimit(database, scope);
}
