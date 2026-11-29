import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { buildBaseSchemaSql, buildMeasurementAnalyticsAggregateSql, MEASUREMENT_ANALYTICS_BUCKETS, type MeasurementAnalyticsBaseBucket } from "../src/timeseries/schema.js";
import { createCanonicalCollisionsSql, reconcileCanonicalCollisionsSql } from "../src/timeseries/store/canonical-aggregate-collisions.js";
import { measurementAggregateFreshnessSql } from "../src/timeseries/store/measurement-aggregate-freshness.js";
import { FakePool, queryResult, storeFor } from "./timeseries-store-test-support.js";

function materializeCanonicalFixtureSql(base: MeasurementAnalyticsBaseBucket): string {
  const width = MEASUREMENT_ANALYTICS_BUCKETS[base].interval;
  return buildMeasurementAnalyticsAggregateSql("telemetry", base, "canonical")
    .replace("WITH (timescaledb.continuous, timescaledb.materialized_only = true)", "")
    .replace("WITH NO DATA", "")
    .replaceAll(`time_bucket(INTERVAL '${width}', sample.observed_at)`,
      `date_bin(INTERVAL '${width}', sample.observed_at, TIMESTAMPTZ '1970-01-01T00:00:00Z')`)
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

it("merges certified thermal weights and fixed buckets across a UTC day and a daylight-saving change", async () => {
  const db = new PGlite();
  try {
    await db.exec("SET TIME ZONE 'Europe/Helsinki'");
    for (const sql of buildBaseSchemaSql("telemetry")) await db.exec(sql);
    await db.exec(`ALTER TABLE telemetry.measurement_samples DROP CONSTRAINT measurement_samples_pkey,
      ADD UNIQUE NULLS NOT DISTINCT (sensor_id, metric, observed_at, source, data_mode);
      INSERT INTO telemetry.measurement_samples
        (sensor_id, metric, observed_at, source, quality, canonical_unit, value, data_mode) VALUES
        ('room','temperature','2026-10-24T23:59Z','api','good','C',19,NULL),
        ('room','temperature','2026-10-25T00:01Z','api','good','C',20,'live'),
        ('room','temperature','2026-10-25T00:02Z','api','estimated','C',24,'live'),
        ('room','temperature','2026-10-25T00:02Z','api','good','C',80,NULL),
        ('room','temperature','2026-10-25T00:03Z','api','stale','C',99,'live'),
        ('room','temperature','2026-10-25T00:03Z','mock','good','C',50,'demo'),
        ('room','temperature','2026-10-25T00:03Z','replay','good','C',100,'demo'),
        ('room','humidity','2026-10-25T00:03Z','api','good','%',45,'live'),
        ('room','temperature','2026-10-25T23:59Z','api','good','C',16,NULL),
        ('room','temperature','2026-10-26T00:02Z','api','good','C',26,'live'),
        ('room','temperature','2026-10-26T00:04Z','api','good','C',28,'live');`);
    const pool = new FakePool(async ({ text, values }) => queryResult((await db.query(text, values)).rows));
    const store = storeFor(pool);
    const dayStart = "2026-10-25T00:00:00.000Z";
    const nextDay = "2026-10-26T00:00:00.000Z";
    const thermal = { sensorId: "room", metrics: ["temperature", "humidity"], from: "2026-10-24T23:58:00Z",
      to: "2026-10-26T00:02:00.000Z", bucketMinutes: 5, excludeSynthetic: true } as const;
    const fixed = { sensorId: "room", metric: "temperature", from: dayStart, to: "2026-10-25T12:02:00Z", bucket: "1d" } as const;
    const edge = { ...fixed, bucket: "5m" as const, from: "2026-10-25T00:02Z", to: thermal.to };
    const rawThermal = await store.thermalMeasurementHistory(thermal);
    expect(rawThermal.map(({ value }) => value)).toEqual([19, 45, 20.8, 16, 26]);
    const rawWithMock = await store.thermalMeasurementHistory({ ...thermal, excludeSynthetic: false });
    expect(rawWithMock[2]?.value).toBeCloseTo(76 / 2.25);
    const rawFixed = await store.measurementBuckets(fixed);
    expect(rawFixed).toMatchObject([{ bucketStart: dayStart, sampleCount: 6, average: 51.5 }]);
    const rawEdge = await store.measurementBuckets(edge);
    expect(rawEdge.map(({ average }) => average)).toEqual([16, 27]);
    await db.exec(createCanonicalCollisionsSql("telemetry"));
    await db.query(reconcileCanonicalCollisionsSql("telemetry"), [dayStart, nextDay]);
    for (const base of ["5m", "1d"] as const) await db.exec(materializeCanonicalFixtureSql(base));
    await db.exec(measurementAggregateFreshnessSql("telemetry", "canonical"));
    await db.exec(`INSERT INTO telemetry.canonical_measurement_aggregate_days (day_start, archive_generation, delete_epoch)
      SELECT '2026-10-25', archive.generation, epoch.revision FROM telemetry.stugu_archive_generation archive
      CROSS JOIN telemetry.canonical_measurement_aggregate_epoch epoch;`);
    expect(await store.thermalMeasurementHistory(thermal)).toEqual(rawThermal);
    expect(pool.queries.at(-1)?.text).toContain("fresh_days AS MATERIALIZED");
    expect(await store.thermalMeasurementHistory({ ...thermal, excludeSynthetic: false })).toEqual(rawWithMock);
    expect(await store.measurementBuckets(fixed)).toEqual(rawFixed);
    expect(pool.queries.at(-1)?.text).toContain("fresh_days AS MATERIALIZED");
    expect(await store.measurementBuckets(edge)).toEqual(rawEdge);

    await db.exec(`UPDATE telemetry.measurement_samples SET value=30
      WHERE sensor_id='room' AND metric='temperature' AND observed_at='2026-10-25T00:02Z' AND data_mode='live'`);
    expect((await store.thermalMeasurementHistory(thermal))[2]?.value).toBe(22);
    expect(await store.measurementBuckets(fixed)).toMatchObject([{ bucketStart: dayStart, sampleCount: 6, average: 52.5 }]);
  } finally {
    await db.close();
  }
}, 30_000);
