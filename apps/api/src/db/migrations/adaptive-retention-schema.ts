export const adaptiveRetentionSchema = `
  CREATE TABLE IF NOT EXISTS adaptive_retired_episode_revisions (
    epoch_id TEXT NOT NULL REFERENCES adaptive_evidence_epochs(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('higher', 'lower')),
    last_revision INTEGER NOT NULL CHECK (last_revision > 0),
    PRIMARY KEY (epoch_id, direction)
  );
  CREATE TABLE IF NOT EXISTS adaptive_retention_progress (
    lane TEXT PRIMARY KEY,
    scan_day INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    row_id INTEGER NOT NULL,
    complete INTEGER NOT NULL CHECK (complete IN (0, 1))
  );
  CREATE INDEX IF NOT EXISTS idx_adaptive_climate_episode_age ON adaptive_climate_episode_revisions(recorded_at);
  CREATE INDEX IF NOT EXISTS idx_adaptive_reference_episode_age ON adaptive_reference_episode_revisions(recorded_at);
  CREATE INDEX IF NOT EXISTS idx_adaptive_climate_artifact_age ON adaptive_climate_artifacts(recorded_at);
  CREATE INDEX IF NOT EXISTS idx_adaptive_reference_artifact_age ON adaptive_reference_artifacts(recorded_at);
  CREATE INDEX IF NOT EXISTS idx_adaptive_prediction_artifact ON adaptive_climate_predictions(epoch_id, artifact_version, artifact_cutoff);
`;
