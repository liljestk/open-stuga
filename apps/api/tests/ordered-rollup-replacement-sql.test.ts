import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBaseSchemaSql } from "../src/timeseries/schema.js";
import { FakePool, queryResult, storeFor } from "./timeseries-store-test-support.js";

it("rebuilds a clean legacy variant under a new version after preparing measurement identities", async () => {
  const db = new PGlite();
  try {
    for (const sql of buildBaseSchemaSql("telemetry")) await db.exec(sql);
    const store = storeFor(new FakePool(async ({ text, values }) => {
      const result = await db.query<Record<string, unknown>>(text, values);
      return queryResult(result.rows, result.affectedRows);
    }));
    const day = "2026-09-02T00:00:00.000Z";
    const minute = "2026-09-02T00:01:00.000Z";
    const sample = { sensorId: "meter", metric: "power", canonicalUnit: "W", source: "api", quality: "good" };
    await store.upsertMeasurementSamples([
      { ...sample, timestamp: day, value: 70 },
      { ...sample, timestamp: minute, value: 60 },
      { ...sample, timestamp: "2026-09-02T00:02:00.000Z", value: 20 },
    ]);
    await store.enqueueMeasurementOrderedRollups([{ sensorId: "meter", metric: "power", aggregation: "time_weighted_mean" }],
      day, "2026-09-03T00:00:00.000Z", 3, "real", 900);
    expect(await store.rebuildNextMeasurementOrderedRollup()).toMatchObject({ processed: true, stale: false });
    const built = async () => (await db.query("SELECT built_algorithm_version, current_seq = clean_seq AS clean FROM telemetry.measurement_ordered_rollup_dirty")).rows[0];
    expect(await built()).toEqual({ built_algorithm_version: 2, clean: true });
    await db.exec(`ALTER TABLE telemetry.measurement_samples DROP CONSTRAINT measurement_samples_pkey,
      ADD UNIQUE NULLS NOT DISTINCT (sensor_id, metric, observed_at, source, data_mode);
      INSERT INTO telemetry.measurement_samples
        (sensor_id, metric, observed_at, source, quality, canonical_unit, value, data_mode) VALUES
        ('meter','power','2026-09-02T00:00Z','api','good','W',12,'live'),
        ('meter','power','2026-09-02T00:01Z','api','stale','W',90,'live');`);
    store.invalidateInitialization();
    expect(await store.rebuildNextMeasurementOrderedRollup()).toMatchObject({ processed: true, stale: false });
    expect(await built()).toEqual({ built_algorithm_version: 3, clean: true });
    const states = async () => (await db.query(`SELECT algorithm_version, sample_count::INTEGER AS samples,
      sum_value FROM telemetry.measurement_ordered_rollups ORDER BY algorithm_version`)).rows;
    expect(await states()).toEqual([
      { algorithm_version: 2, samples: 3, sum_value: 150 }, { algorithm_version: 3, samples: 2, sum_value: 32 },
    ]);
    expect(await store.rebuildNextMeasurementOrderedRollup()).toEqual({ processed: false });
    await store.upsertMeasurementSamples([{ ...sample, timestamp: day, value: 15, dataMode: "live" }]);
    expect(await built()).toEqual({ built_algorithm_version: 3, clean: false });
    expect(await store.rebuildNextMeasurementOrderedRollup()).toMatchObject({ processed: true, stale: false });
    expect((await states())[1]).toEqual({ algorithm_version: 3, samples: 2, sum_value: 35 });
  } finally {
    await db.close();
  }
}, 30_000);

describe("closed-day rollup replacement", () => {
  const db = new PGlite();
  const pool = new FakePool(async ({ text, values }) => {
    const result = await db.query<Record<string, unknown>>(text, values);
    return queryResult(result.rows, result.affectedRows);
  });
  const store = storeFor(pool);
  beforeAll(async () => {
    await db.exec("SET TIME ZONE 'UTC'");
    for (const sql of buildBaseSchemaSql("telemetry")) await db.exec(sql);
    await db.exec(`ALTER TABLE telemetry.measurement_ordered_rollups RENAME TO rollups_shape;
      CREATE TABLE telemetry.measurement_ordered_rollups
        (LIKE telemetry.rollups_shape INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
        PARTITION BY RANGE (bucket_start);
      CREATE TABLE telemetry.rollup_august PARTITION OF telemetry.measurement_ordered_rollups
        FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
      CREATE TABLE telemetry.rollup_september PARTITION OF telemetry.measurement_ordered_rollups
        FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');
      CREATE TABLE telemetry.rollup_october PARTITION OF telemetry.measurement_ordered_rollups
        FOR VALUES FROM ('2026-10-01') TO ('2026-11-01');
      INSERT INTO telemetry.measurement_samples
        (sensor_id,metric,observed_at,source,value,canonical_unit,quality)
      SELECT 'meter','power',TIMESTAMPTZ '2026-09-02' + n * INTERVAL '5 minutes','api',1000,'W','good'
      FROM generate_series(0,12) n;`);
    await store.enqueueMeasurementOrderedRollups([
      { sensorId: "meter", metric: "power", aggregation: "time_weighted_mean" },
    ], "2026-09-02", "2026-09-03", 3, "real", 900);
  }, 30_000);
  afterAll(async () => { await db.close(); });

  it("rebuilds a closed day and prunes every unrelated time partition", async () => {
    await expect(store.rebuildNextMeasurementOrderedRollup({ timeoutMs: 15_000 }))
      .resolves.toMatchObject({ processed: true, stale: false, generatedRows: 5 });
    const current = (await db.query<Record<string, unknown>>(`SELECT clean_seq,current_seq,last_error
      FROM telemetry.measurement_ordered_rollup_dirty WHERE sensor_id='meter'`)).rows[0]!;
    expect(current.clean_seq).toBe(current.current_seq);
    expect(current.last_error).toBeNull();
    const totals = (await db.query<Record<string, unknown>>(`SELECT sum(sample_count) samples,
      sum(sum_value) sum_value FROM telemetry.measurement_ordered_rollups`)).rows[0]!;
    expect(Number(totals.samples)).toBe(13);
    expect(Number(totals.sum_value)).toBe(13000);
    const deletion = pool.queries.find(item => item.text.startsWith("DELETE FROM")
      && item.text.includes("measurement_ordered_rollups"))!;
    const plan = (await db.query<Record<string, unknown>>(
      `EXPLAIN (FORMAT JSON) ${deletion.text}`, deletion.values,
    )).rows[0]!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>;
    const relations = new Set<string>();
    const visit = (node: Record<string, unknown>): void => {
      const relation = node["Relation Name"];
      if (typeof relation === "string" && relation.startsWith("rollup_")) relations.add(relation);
      for (const child of (node.Plans ?? []) as Array<Record<string, unknown>>) visit(child);
    };
    visit(plan[0]!.Plan);
    expect([...relations]).toEqual(["rollup_september"]);
  });
});
