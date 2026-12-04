export const FORECAST_EVALUATION_SCHEMA_SQL = `
      CREATE TABLE IF NOT EXISTS forecast_evaluations (
        sensor_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        evaluated_on TEXT NOT NULL,
        algorithm_version TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL CHECK (status IN ('ready', 'no-skill', 'insufficient-history')),
        skill_6h REAL,
        skill_24h REAL,
        coverage_90 REAL,
        computed_at TEXT NOT NULL,
        evaluation_json TEXT NOT NULL CHECK (json_valid(evaluation_json)),
        PRIMARY KEY (sensor_id, metric, evaluated_on)
      );
      CREATE INDEX IF NOT EXISTS idx_forecast_evaluations_recent
        ON forecast_evaluations(evaluated_on DESC);
      CREATE TABLE IF NOT EXISTS verified_forecast_evaluations (
        sensor_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        data_mode TEXT NOT NULL CHECK (data_mode IN ('demo', 'live')),
        evaluated_on TEXT NOT NULL,
        evidence_key TEXT NOT NULL,
        evaluation_json TEXT NOT NULL CHECK (json_valid(evaluation_json)),
        PRIMARY KEY (sensor_id, metric, data_mode, evaluated_on)
      );
      CREATE INDEX IF NOT EXISTS idx_verified_forecast_evaluations_recent
        ON verified_forecast_evaluations(data_mode, evaluated_on DESC);
      `;
