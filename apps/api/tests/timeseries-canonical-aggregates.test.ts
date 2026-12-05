import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { buildBaseSchemaSql, buildMeasurementAnalyticsAggregateSql, MEASUREMENT_ANALYTICS_BUCKETS, type MeasurementAnalyticsBaseBucket } from "../src/timeseries/schema.js";
import { createCanonicalCollisionsSql, reconcileCanonicalCollisionsSql } from "../src/timeseries/store/canonical-aggregate-collisions.js";
import { measurementAggregateFreshnessSql, type MaterializedMeasurementScope } from "../src/timeseries/store/measurement-aggregate-freshness.js";
import { FakePool, queryResult, storeFor } from "./timeseries-store-test-support.js";

function materializeFixtureSql(base: MeasurementAnalyticsBaseBucket, scope: MaterializedMeasurementScope = "canonical"): string {
  const width = MEASUREMENT_ANALYTICS_BUCKETS[base].interval;
  const observed = scope === "canonical" ? "sample.observed_at" : "observed_at";
  return buildMeasurementAnalyticsAggregateSql("telemetry", base, scope)
    .replace("WITH (timescaledb.continuous, timescaledb.materialized_only = true)", "")
    .replace("WITH NO DATA", "")
    .replaceAll(`time_bucket(INTERVAL '${width}', ${observed})`,
      `date_bin(INTERVAL '${width}', ${observed}, TIMESTAMPTZ '1970-01-01T00:00:00Z')`)
    .replace(`first(value, ${observed})`, `(array_agg(value ORDER BY ${observed}))[1]`)
    .replace(`last(value, ${observed})`, `(array_agg(value ORDER BY ${observed} DESC))[1]`);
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
    for (const base of ["1m", "5m", "1h"] as const) await db.exec(materializeFixtureSql(base));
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
    const verifiedThermal = { ...thermal, dataMode: "live" } as const;
    const rawVerifiedThermal = await store.thermalMeasurementHistory(verifiedThermal);
    expect(rawVerifiedThermal.map(({ value }) => value)).toEqual([45, 20.8, 26]);
    const demoThermal = { ...thermal, dataMode: "demo", excludeSynthetic: false } as const;
    const rawDemoThermal = await store.thermalMeasurementHistory(demoThermal);
    expect(rawDemoThermal.map(({ value }) => value)).toEqual([50]);
    const rawWithMock = await store.thermalMeasurementHistory({ ...thermal, excludeSynthetic: false });
    expect(rawWithMock[2]?.value).toBeCloseTo(76 / 2.25);
    const rawFixed = await store.measurementBuckets(fixed);
    expect(rawFixed).toMatchObject([{ bucketStart: dayStart, sampleCount: 6, average: 51.5 }]);
    const rawEdge = await store.measurementBuckets(edge);
    expect(rawEdge.map(({ average }) => average)).toEqual([16, 27]);
    await db.exec(createCanonicalCollisionsSql("telemetry"));
    await db.query(reconcileCanonicalCollisionsSql("telemetry"), [dayStart, nextDay]);
    for (const base of ["5m", "1d"] as const) await db.exec(materializeFixtureSql(base));
    await db.exec(materializeFixtureSql("5m", "verified"));
    await db.exec(measurementAggregateFreshnessSql("telemetry", "canonical"));
    await db.exec(`INSERT INTO telemetry.canonical_measurement_aggregate_days (day_start, archive_generation, delete_epoch)
      SELECT '2026-10-25', archive.generation, epoch.revision FROM telemetry.stugu_archive_generation archive
      CROSS JOIN telemetry.canonical_measurement_aggregate_epoch epoch;`);
    await db.exec(measurementAggregateFreshnessSql("telemetry", "verified"));
    await db.exec(`INSERT INTO telemetry.verified_measurement_aggregate_days (day_start, archive_generation, delete_epoch)
      SELECT '2026-10-25', archive.generation, epoch.revision FROM telemetry.stugu_archive_generation archive
      CROSS JOIN telemetry.verified_measurement_aggregate_epoch epoch;`);
    expect(await store.thermalMeasurementHistory(thermal)).toEqual(rawThermal);
    expect(pool.queries.at(-1)?.text).toContain("fresh_days AS MATERIALIZED");
    expect(await store.thermalMeasurementHistory({ ...thermal, excludeSynthetic: false })).toEqual(rawWithMock);
    expect(await store.thermalMeasurementHistory(verifiedThermal)).toEqual(rawVerifiedThermal);
    expect(pool.queries.at(-1)?.text).toContain("verified_measurement_aggregate_days");
    expect(await store.thermalMeasurementHistory(demoThermal)).toEqual(rawDemoThermal);
    expect(await store.measurementBuckets(fixed)).toEqual(rawFixed);
    expect(pool.queries.at(-1)?.text).toContain("fresh_days AS MATERIALIZED");
    expect(await store.measurementBuckets(edge)).toEqual(rawEdge);

    await db.exec(`UPDATE telemetry.measurement_samples SET value=30
      WHERE sensor_id='room' AND metric='temperature' AND observed_at='2026-10-25T00:02Z' AND data_mode='live'`);
    expect((await store.thermalMeasurementHistory(thermal))[2]?.value).toBe(22);
    expect((await store.thermalMeasurementHistory(verifiedThermal)).map(({ value }) => value)).toEqual([45, 22, 26]);
    expect(await store.measurementBuckets(fixed)).toMatchObject([{ bucketStart: dayStart, sampleCount: 6, average: 52.5 }]);
  } finally {
    await db.close();
  }
}, 30_000);

it("counts ordered quality exclusions on certified days and raw gaps for each archive scope", async () => {
  const db = new PGlite();
  try {
    for (const sql of buildBaseSchemaSql("telemetry")) await db.exec(sql);
    await db.exec(`ALTER TABLE telemetry.measurement_samples DROP CONSTRAINT measurement_samples_pkey,
      ADD UNIQUE NULLS NOT DISTINCT (sensor_id, metric, observed_at, source, data_mode);
      INSERT INTO telemetry.measurement_samples
        (sensor_id, metric, observed_at, source, quality, canonical_unit, value, data_mode)
      SELECT 'meter', 'power', observed_at::TIMESTAMPTZ, source, quality, 'W', 500, mode
      FROM (VALUES
        ('2026-09-01T23:59Z','api','stale','live'),
        ('2026-09-02T00:00Z','api','good','live'),
        ('2026-09-02T00:00Z','alternate','good','live'),
        ('2026-09-02T00:01Z','api','stale','live'),
        ('2026-09-02T00:01Z','api','good',NULL),
        ('2026-09-02T00:01Z','alternate','stale','live'),
        ('2026-09-02T00:02Z','api','estimated','live'),
        ('2026-09-02T00:02Z','mock','stale','demo'),
        ('2026-09-02T00:02Z','other','stale',NULL),
        ('2026-09-03T00:01Z','api','stale','live'),
        ('2026-09-04T00:01Z','api','good','live'),
        ('2026-09-04T00:01Z','api','stale',NULL),
        ('2026-09-04T23:59Z','replay','stale','demo'),
        ('2026-09-05T00:00Z','api','stale','live')
      ) fixture(observed_at, source, quality, mode);`);
    const pool = new FakePool(async ({ text, values }) => queryResult((await db.query(text, values)).rows));
    const store = storeFor(pool);
    const ordered = { sensorId: "meter", metric: "power", aggregation: "time_weighted_mean" } as const;
    const input = { series: [ordered], from: "2026-09-01T23:58:00Z", to: "2026-09-05T00:00:00Z",
      resolution: "1h", qualities: ["good"], excludeSynthetic: true, summary: { resolution: "15m", series: [ordered] } } as const;
    const cases = [
      [input, 6],
      [{ ...input, excludeSynthetic: false }, 8],
      [{ ...input, dataMode: "live" as const }, 5],
      [{ ...input, dataMode: "demo" as const, excludeSynthetic: false }, 2],
    ] as const;
    const raw = await Promise.all(cases.map(([query]) => store.measurementAnalyticsRollup(query)));
    expect(raw.map((result) => result.series[0]?.excludedSampleCount)).toEqual(cases.map(([, count]) => count));
    expect(raw[0]?.series[0]?.sampleCount).toBe(2);

    await db.exec(createCanonicalCollisionsSql("telemetry"));
    await db.query(reconcileCanonicalCollisionsSql("telemetry"), [input.from, input.to]);
    for (const scope of ["canonical", "verified"] as const) {
      await db.exec(materializeFixtureSql("1d", scope));
      await db.exec(measurementAggregateFreshnessSql("telemetry", scope));
      await db.exec(`INSERT INTO telemetry.${scope}_measurement_aggregate_days (day_start, archive_generation, delete_epoch)
        SELECT day_start, archive.generation, epoch.revision FROM telemetry.stugu_archive_generation archive
        CROSS JOIN telemetry.${scope}_measurement_aggregate_epoch epoch
        CROSS JOIN (VALUES ('2026-09-02'::DATE), ('2026-09-04'::DATE)) day(day_start);`);
    }
    for (const [index, [query]] of cases.entries()) {
      const before = pool.queries.length;
      expect(await store.measurementAnalyticsRollup(query)).toEqual(raw[index]);
      const readings = pool.queries.slice(before).filter(({ text }) => text.includes("series_counts AS"));
      expect(readings).toHaveLength(1);
      expect(readings[0]?.text).toContain("excluded_counts AS MATERIALIZED");
    }

    await store.upsertMeasurementSamples([{ sensorId: "meter", metric: "power", timestamp: "2026-09-02T00:04:00Z",
      source: "api", quality: "stale", canonicalUnit: "W", value: 500 }]);
    expect((await store.measurementAnalyticsRollup(input)).series[0]?.excludedSampleCount).toBe(7);
    expect((await store.measurementAnalyticsRollup({ ...input, dataMode: "live" })).series[0]?.excludedSampleCount).toBe(5);
  } finally {
    await db.close();
  }
}, 30_000);
