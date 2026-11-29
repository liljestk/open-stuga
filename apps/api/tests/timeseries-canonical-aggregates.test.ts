import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { buildBaseSchemaSql, buildMeasurementAnalyticsAggregateSql } from "../src/timeseries/schema.js";
import { createCanonicalCollisionsSql, reconcileCanonicalCollisionsSql } from "../src/timeseries/store/canonical-aggregate-collisions.js";
import { measurementAggregateFreshnessSql } from "../src/timeseries/store/measurement-aggregate-freshness.js";
import { FakePool, queryResult, storeFor } from "./timeseries-store-test-support.js";

function materializeCanonicalFixtureSql(base: "1m" | "5m" | "1h"): string {
  const width = { "1m": "1 minute", "5m": "5 minutes", "1h": "1 hour" }[base];
  return buildMeasurementAnalyticsAggregateSql("telemetry", base, "canonical")
    .replace("WITH (timescaledb.continuous, timescaledb.materialized_only = true)", "")
    .replace("WITH NO DATA", "")
    .replaceAll(`time_bucket(INTERVAL '${width}', sample.observed_at)`,
      `date_bin(INTERVAL '${width}', sample.observed_at, TIMESTAMPTZ '1970-01-01')`)
    .replace("first(value, sample.observed_at)", "(array_agg(value ORDER BY sample.observed_at))[1]")
    .replace("last(value, sample.observed_at)", "(array_agg(value ORDER BY sample.observed_at DESC))[1]");
}

it("reads certified canonical buckets with raw gaps and falls back after an unclassified write", async () => {
  const db = new PGlite();
  const from = "2026-09-01T00:00:00.000Z";
  const edge = "2026-09-02T00:00:00.000Z";
  const to = "2026-09-03T01:00:00.000Z";
  try {
    for (const sql of buildBaseSchemaSql("telemetry")) await db.exec(sql);
    await db.exec(`ALTER TABLE telemetry.measurement_samples DROP CONSTRAINT measurement_samples_pkey,
      ADD UNIQUE NULLS NOT DISTINCT (sensor_id, metric, observed_at, source, data_mode);
      INSERT INTO telemetry.measurement_samples
        (sensor_id, metric, observed_at, source, quality, canonical_unit, value, data_mode) VALUES
        ('room','temperature','2026-09-01T00:02Z','api','good','C',99,NULL),
        ('room','temperature','2026-09-01T00:02Z','api','good','C',20,'live'),
        ('room','temperature','2026-09-01T00:03Z','api','good','C',22,'live'),
        ('room','temperature','2026-09-01T00:04Z','api','stale','C',17,'live'),
        ('room','temperature','2026-09-01T00:04Z','api','good','C',80,NULL),
        ('room','temperature','2026-09-02T00:02Z','api','good','C',24,NULL),
        ('room','temperature','2026-09-03T00:02Z','api','good','C',26,'live');`);
    const pool = new FakePool(async ({ text, values }) => queryResult((await db.query(text, values)).rows));
    const store = storeFor(pool);
    const input = { from, to, resolution: "1h", qualities: ["good"], excludeSynthetic: true,
      series: [{ sensorId: "room", metric: "temperature", aggregation: "last" }] } as const;
    const raw = await store.measurementAnalyticsRollup(input);
    expect(raw.series[0]).toMatchObject({ sampleCount: 4, excludedSampleCount: 1 });
    expect(raw.series[0]?.buckets.map(({ value }) => value)).toEqual([22, 24, 26]);
    const history = { sensorId: "room", metric: "temperature", from, to: "2026-09-03T00:02:00Z",
      includeMetadata: false, limit: 3, excludeSynthetic: true } as const;
    const widths = [60, 300, 420, 3_600];
    const rawCharts = await Promise.all(widths.map((bucketSeconds) =>
      store.measurementHistoryBucketed({ ...history, bucketSeconds })));
    expect(rawCharts.every((rows) => rows.at(-1)?.value === 26)).toBe(true);

    await db.exec(createCanonicalCollisionsSql("telemetry"));
    await db.query(reconcileCanonicalCollisionsSql("telemetry"), [from, edge]);
    const collisionCount = async () => (await db.query<{ count: number }>(
      "SELECT count(*)::INT AS count FROM telemetry.measurement_analytics_collisions")).rows[0]?.count;
    expect(await collisionCount()).toBe(2);
    // Materialize the same grouped rows using PostgreSQL's bucket and ordered aggregates.
    for (const base of ["1m", "5m", "1h"] as const) await db.exec(materializeCanonicalFixtureSql(base));
    await db.exec(measurementAggregateFreshnessSql("telemetry", "canonical"));
    await db.exec(`INSERT INTO telemetry.canonical_measurement_aggregate_days (day_start, archive_generation, delete_epoch)
      SELECT '2026-09-01', archive.generation, epoch.revision FROM telemetry.stugu_archive_generation archive
      CROSS JOIN telemetry.canonical_measurement_aggregate_epoch epoch;`);
    expect(await store.measurementAnalyticsRollup(input)).toEqual(raw);
    expect(pool.queries.at(-1)?.text).toContain("fresh_days AS MATERIALIZED");
    for (const [index, bucketSeconds] of widths.entries()) {
      expect(await store.measurementHistoryBucketed({ ...history, bucketSeconds })).toEqual(rawCharts[index]);
      expect(pool.queries.at(-1)?.text).toContain("fresh_days AS MATERIALIZED");
    }
    // Remove the verified collision and update its replacement's value.
    await db.exec(`DELETE FROM telemetry.measurement_samples WHERE data_mode='live' AND observed_at='2026-09-01T00:04Z';
      UPDATE telemetry.measurement_samples SET value=30 WHERE data_mode IS NULL AND observed_at='2026-09-01T00:04Z';`);
    const changed = await store.measurementAnalyticsRollup(input);
    expect(changed.series[0]).toMatchObject({ sampleCount: 5, excludedSampleCount: 0 });
    expect(changed.series[0]?.buckets.map(({ value }) => value)).toEqual([30, 24, 26]);
    const corrected = await store.measurementHistoryBucketed({ ...history, limit: 3, bucketSeconds: 3_600 });
    expect(corrected.map(({ value }) => value)).toEqual([24, 24, 26]);
    await db.query(reconcileCanonicalCollisionsSql("telemetry"), [from, edge]);
    expect(await collisionCount()).toBe(1);
  } finally {
    await db.close();
  }
}, 30_000);
