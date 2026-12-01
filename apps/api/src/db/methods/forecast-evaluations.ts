import type { DataMode, MeasurementForecastEvaluation } from "@climate-twin/contracts";
import { requireAnalyticsDataMode } from "../../analytics/data-mode.js";
import { registerDatabaseMethods } from "../core.js";

/** A year of daily evaluations is enough evidence for long-run skill. */
const RETENTION_DAYS = 400;

interface EvaluationRow {
  evaluation_json: string;
}

interface VerifiedForecastEvidence {
  dataMode: DataMode;
  evidenceKey: string;
}

declare module "../core.js" {
  interface DatabaseInternals {
    saveVerifiedForecastEvaluation(evaluation: MeasurementForecastEvaluation, evidence: VerifiedForecastEvidence): void;
    cachedVerifiedForecastEvaluation(sensorId: string, metric: string, evidence: VerifiedForecastEvidence): MeasurementForecastEvaluation | null;
    listVerifiedForecastEvaluations(since: string, dataMode: DataMode): MeasurementForecastEvaluation[];
    /** Keeps one evaluation per sensor, metric and UTC day; later ones that day replace it. */
    saveForecastEvaluation(evaluation: MeasurementForecastEvaluation): void;
    latestForecastEvaluation(sensorId: string, metric: string): MeasurementForecastEvaluation | null;
    /** Daily evaluations since a UTC date (YYYY-MM-DD), oldest first. */
    listForecastEvaluations(since: string, sensorId?: string): MeasurementForecastEvaluation[];
  }

  interface ClimateDatabaseCore {
    saveVerifiedForecastEvaluation(evaluation: MeasurementForecastEvaluation, evidence: VerifiedForecastEvidence): void;
    cachedVerifiedForecastEvaluation(sensorId: string, metric: string, evidence: VerifiedForecastEvidence): MeasurementForecastEvaluation | null;
    listVerifiedForecastEvaluations(since: string, dataMode: DataMode): MeasurementForecastEvaluation[];
    saveForecastEvaluation(evaluation: MeasurementForecastEvaluation): void;
    latestForecastEvaluation(sensorId: string, metric: string): MeasurementForecastEvaluation | null;
    listForecastEvaluations(since: string, sensorId?: string): MeasurementForecastEvaluation[];
  }
}

registerDatabaseMethods({
  saveVerifiedForecastEvaluation(evaluation: MeasurementForecastEvaluation, { dataMode, evidenceKey }: VerifiedForecastEvidence): void {
    this.immediateTransaction(() => {
      requireAnalyticsDataMode(this, dataMode);
      this.db.prepare(`INSERT INTO verified_forecast_evaluations
        (sensor_id, metric, data_mode, evaluated_on, evidence_key, evaluation_json)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(sensor_id, metric, data_mode, evaluated_on) DO UPDATE SET
          evidence_key = excluded.evidence_key, evaluation_json = excluded.evaluation_json`)
        .run(evaluation.sensorId, evaluation.metric, dataMode, evaluation.computedAt.slice(0, 10),
          evidenceKey, JSON.stringify(evaluation));
      const cutoff = new Date(Date.parse(evaluation.computedAt) - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
      this.db.prepare("DELETE FROM verified_forecast_evaluations WHERE data_mode = ? AND evaluated_on < ?").run(dataMode, cutoff);
    });
  },
  cachedVerifiedForecastEvaluation(sensorId: string, metric: string, { dataMode, evidenceKey }: VerifiedForecastEvidence): MeasurementForecastEvaluation | null {
    const row = this.db.prepare(`SELECT evidence_key, evaluation_json FROM verified_forecast_evaluations
      WHERE sensor_id = ? AND metric = ? AND data_mode = ? ORDER BY evaluated_on DESC LIMIT 1`)
      .get(sensorId, metric, dataMode) as (EvaluationRow & { evidence_key: string }) | undefined;
    return row?.evidence_key === evidenceKey ? JSON.parse(row.evaluation_json) as MeasurementForecastEvaluation : null;
  },
  listVerifiedForecastEvaluations(since: string, dataMode: DataMode): MeasurementForecastEvaluation[] {
    const rows = this.db.prepare(`SELECT evaluation_json FROM verified_forecast_evaluations
      WHERE data_mode = ? AND evaluated_on >= ? ORDER BY evaluated_on, sensor_id, metric`)
      .all(dataMode, since) as unknown as EvaluationRow[];
    return rows.map((row) => JSON.parse(row.evaluation_json) as MeasurementForecastEvaluation);
  },
  saveForecastEvaluation(evaluation: MeasurementForecastEvaluation): void {
    const evaluatedOn = evaluation.computedAt.slice(0, 10);
    this.db.prepare(`INSERT INTO forecast_evaluations (sensor_id, metric, evaluated_on, algorithm_version, model, status,
        skill_6h, skill_24h, coverage_90, computed_at, evaluation_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sensor_id, metric, evaluated_on) DO UPDATE SET algorithm_version = excluded.algorithm_version,
        model = excluded.model, status = excluded.status, skill_6h = excluded.skill_6h, skill_24h = excluded.skill_24h,
        coverage_90 = excluded.coverage_90, computed_at = excluded.computed_at, evaluation_json = excluded.evaluation_json`)
      .run(evaluation.sensorId, evaluation.metric, evaluatedOn, evaluation.algorithmVersion, evaluation.model,
        evaluation.status, evaluation.skill6h, evaluation.skill24h, evaluation.coverage90, evaluation.computedAt,
        JSON.stringify(evaluation));
    const cutoff = new Date(Date.parse(evaluation.computedAt) - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    this.db.prepare("DELETE FROM forecast_evaluations WHERE evaluated_on < ?").run(cutoff);
  },
  latestForecastEvaluation(sensorId: string, metric: string): MeasurementForecastEvaluation | null {
    const row = this.db.prepare(`SELECT evaluation_json FROM forecast_evaluations
      WHERE sensor_id = ? AND metric = ? ORDER BY evaluated_on DESC LIMIT 1`)
      .get(sensorId, metric) as unknown as EvaluationRow | undefined;
    return row ? JSON.parse(row.evaluation_json) as MeasurementForecastEvaluation : null;
  },
  listForecastEvaluations(since: string, sensorId?: string): MeasurementForecastEvaluation[] {
    const rows = (sensorId
      ? this.db.prepare(`SELECT evaluation_json FROM forecast_evaluations
          WHERE evaluated_on >= ? AND sensor_id = ? ORDER BY evaluated_on, sensor_id, metric`).all(since, sensorId)
      : this.db.prepare(`SELECT evaluation_json FROM forecast_evaluations
          WHERE evaluated_on >= ? ORDER BY evaluated_on, sensor_id, metric`).all(since)) as unknown as EvaluationRow[];
    return rows.map((row) => JSON.parse(row.evaluation_json) as MeasurementForecastEvaluation);
  },
});
