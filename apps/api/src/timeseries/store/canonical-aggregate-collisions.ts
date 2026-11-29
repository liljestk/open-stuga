import { CANONICAL_MEASUREMENT_COLLISIONS, qualifiedName } from "../schema.js";

export function createCanonicalCollisionsSql(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualifiedName(schema, CANONICAL_MEASUREMENT_COLLISIONS)} (
    observed_at TIMESTAMPTZ NOT NULL,
    sensor_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (observed_at, sensor_id, metric, source)
  )`;
}

/** Replace a bounded window with the colliding keys visible in one snapshot. */
export function reconcileCanonicalCollisionsSql(schema: string): string {
  const collisions = qualifiedName(schema, CANONICAL_MEASUREMENT_COLLISIONS);
  const measurements = qualifiedName(schema, "measurement_samples");
  return `WITH current_keys AS MATERIALIZED (
    SELECT sample.observed_at, sample.sensor_id, sample.metric, sample.source
    FROM ${measurements} sample
    WHERE sample.observed_at >= $1::TIMESTAMPTZ AND sample.observed_at < $2::TIMESTAMPTZ
      AND sample.data_mode IS NULL AND EXISTS (
        SELECT 1 FROM ${measurements} verified
        WHERE verified.observed_at = sample.observed_at AND verified.sensor_id = sample.sensor_id
          AND verified.metric = sample.metric AND verified.source = sample.source
          AND verified.data_mode IS NOT NULL
      )
  ), removed AS (
    DELETE FROM ${collisions} collision
    WHERE collision.observed_at >= $1::TIMESTAMPTZ AND collision.observed_at < $2::TIMESTAMPTZ
      AND NOT EXISTS (
        SELECT 1 FROM current_keys present
        WHERE present.observed_at = collision.observed_at AND present.sensor_id = collision.sensor_id
          AND present.metric = collision.metric AND present.source = collision.source
      )
  )
  INSERT INTO ${collisions} (observed_at, sensor_id, metric, source)
  SELECT observed_at, sensor_id, metric, source FROM current_keys ON CONFLICT DO NOTHING`;
}
