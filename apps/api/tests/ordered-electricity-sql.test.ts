import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBaseSchemaSql } from "../src/timeseries/schema.js";
import { orderedAnalyticsSql } from "../src/timeseries/store/measurement-analytics-rollup-sql.js";
import { measurementCostRollupSql } from "../src/timeseries/store/measurement-cost-rollup-sql.js";
import { FakePool, queryResult, storeFor } from "./timeseries-store-test-support.js";

it("prices canonical prepared measurements from raw rows until their cached states are current", async () => {
  const db = new PGlite();
  try {
    for (const sql of buildBaseSchemaSql("telemetry")) await db.exec(sql);
    await db.exec(`ALTER TABLE telemetry.measurement_samples DROP CONSTRAINT measurement_samples_pkey,
      ADD UNIQUE NULLS NOT DISTINCT (sensor_id, metric, observed_at, source, data_mode);
      INSERT INTO telemetry.measurement_samples
        (sensor_id, metric, observed_at, source, quality, canonical_unit, value, data_mode) VALUES
        ('meter','energy','2026-08-01T00:00Z','api','good','kWh',10,'live'),
        ('meter','energy','2026-08-01T00:00Z','api','good','kWh',50,NULL),
        ('meter','energy','2026-08-01T00:08Z','api','stale','kWh',11,'live'),
        ('meter','energy','2026-08-01T00:08Z','api','good','kWh',60,NULL),
        ('meter','energy','2026-08-01T00:10Z','api','good','kWh',12,'live'),
        ('meter','energy','2026-08-01T00:20Z','api','good','kWh',15,'live'),
        ('meter','power','2026-08-01T00:00Z','api','good','W',1200,'live'),
        ('meter','power','2026-08-01T00:00Z','api','good','W',9000,NULL),
        ('meter','power','2026-08-01T00:10Z','api','good','W',600,'live'),
        ('meter','power','2026-08-01T00:10Z','api','good','W',9000,NULL);
      INSERT INTO telemetry.electricity_price_samples
        (property_id, starts_at, ends_at, source, raw_price_cents_per_kwh, fetched_at) VALUES
        ('property','2026-08-01T00:00Z','2026-08-01T00:15Z','api',10,'2026-08-01T00:00Z'),
        ('property','2026-08-01T00:15Z','2026-08-01T00:30Z','api',20,'2026-08-01T00:15Z');`);
    let invalidateBeforeRead = false;
    const pool = new FakePool(async ({ text, values }) => {
      if (invalidateBeforeRead && text.includes("FROM closed_states")) {
        invalidateBeforeRead = false;
        await db.exec("UPDATE telemetry.measurement_ordered_rollup_generations SET current_seq = current_seq + 1 WHERE metric = 'power'");
      }
      return queryResult((await db.query<Record<string, unknown>>(text, values)).rows);
    });
    const store = storeFor(pool);
    const query = { sensorId: "meter", propertyId: "property", from: "2026-08-01T00:05:00Z", to: "2026-08-01T00:20:00Z", excludeSynthetic: true };
    const energy = await store.energyCostAggregate(query);
    const power = await store.powerCostAggregate(query);
    expect(energy.deltaCount).toBe(2);
    expect(energy.consumptionKwh).toBeCloseTo(4, 9);
    expect(energy.spotCostEur).toBeCloseTo(0.55, 9);
    expect(power.consumptionKwh).toBeCloseTo(0.2, 9);
    expect(power.spotCostEur).toBeCloseTo(0.025, 9);
    expect(pool.queries.filter(({ text }) => text.includes("AS coverage_complete")).map(({ text }) =>
      text.includes("FROM closed_states"))).toEqual([false, false]);
    const rebuilt = [await store.rebuildNextMeasurementOrderedRollup(), await store.rebuildNextMeasurementOrderedRollup()];
    expect(rebuilt.map(({ metric }) => metric).sort()).toEqual(["energy", "power"]);
    expect(rebuilt).toEqual(rebuilt.map(() => expect.objectContaining({ processed: true, stale: false })));
    expect(await store.energyCostAggregate(query)).toEqual(energy);
    expect(await store.powerCostAggregate(query)).toEqual(power);
    expect(pool.queries.filter(({ text }) => text.includes("AS coverage_complete")).map(({ text }) =>
      text.includes("FROM closed_states"))).toEqual([false, false, true, true]);

    const version = await db.query<{ built_algorithm_version: number }>(
      "SELECT DISTINCT built_algorithm_version FROM telemetry.measurement_ordered_rollup_dirty");
    expect(version.rows).toEqual([{ built_algorithm_version: 3 }]);
    // The same generation built by the legacy algorithm is insufficient.
    await db.exec("UPDATE telemetry.measurement_ordered_rollup_dirty SET built_algorithm_version = 2 WHERE metric = 'energy'");
    expect(await store.energyCostAggregate(query)).toEqual(energy);
    expect(pool.queries.at(-1)?.text).not.toContain("FROM closed_states");
    invalidateBeforeRead = true;
    expect(await store.powerCostAggregate(query)).toEqual(power);
    expect(pool.queries.slice(-2).map(({ text }) => text.includes("FROM closed_states"))).toEqual([true, false]);
  } finally {
    await db.close();
  }
}, 30_000);

describe("bounded electricity SQL windows", () => {
  const db = new PGlite();
  beforeAll(async () => {
    await db.exec("SET TIME ZONE 'UTC'");
    for (const sql of buildBaseSchemaSql("telemetry")) await db.exec(sql);
    await db.exec(`CREATE TABLE telemetry.measurement_analytics_v2_1h (
      sensor_id text, metric text, bucket_start timestamptz, source text, quality text, sample_count bigint);
      INSERT INTO telemetry.measurement_samples
        (sensor_id,metric,observed_at,source,quality,canonical_unit,value)
      SELECT 'meter', metric, TIMESTAMPTZ '2026-08-01' + n * INTERVAL '5 minutes',
        'tp-link', 'good', unit, CASE WHEN metric = 'power' THEN 1000 ELSE n / 12.0 END
      FROM generate_series(0, 17570) n
      CROSS JOIN (VALUES ('power','W'),('energy','kWh')) metrics(metric,unit);
      INSERT INTO telemetry.electricity_price_samples
        (property_id,starts_at,ends_at,source,raw_price_cents_per_kwh,margin_cents_per_kwh,fetched_at)
      SELECT 'property', hour, hour + INTERVAL '1 hour' - INTERVAL '1 millisecond', 'api',10,2,hour
      FROM generate_series(TIMESTAMPTZ '2026-08-01', TIMESTAMPTZ '2026-10-01', INTERVAL '1 hour') hour;
      DELETE FROM telemetry.electricity_price_samples WHERE starts_at = TIMESTAMPTZ '2026-09-15 04:00:00Z';
      UPDATE telemetry.electricity_price_samples SET ends_at = TIMESTAMPTZ '2026-09-05 12:10:00Z'
        WHERE starts_at = TIMESTAMPTZ '2026-09-05 12:00:00Z';
      UPDATE telemetry.electricity_price_samples SET ends_at = TIMESTAMPTZ '2026-09-06 06:45:30Z'
        WHERE starts_at = TIMESTAMPTZ '2026-09-06 06:00:00Z';
      INSERT INTO telemetry.electricity_price_samples
        (property_id,starts_at,ends_at,source,raw_price_cents_per_kwh,margin_cents_per_kwh,fetched_at) VALUES
        ('property','2026-09-05 12:10:00Z','2026-09-05 13:00:00Z','api',20,2,'2026-09-05'),
        ('property','2026-09-06 06:45:30Z','2026-09-06 07:00:00Z','api',30,2,'2026-09-06');
      INSERT INTO telemetry.measurement_ordered_rollups (
        algorithm_version,sensor_id,metric,day_start,bucket_start,bucket_seconds,quality_mask,source_scope,
        generation,sample_count,sum_value,minimum,maximum,first_at,first_source,first_value,
        last_at,last_source,last_value,internal_positive_delta,internal_counter_consumption,
        weighted_value_seconds,weighted_seconds,maximum_internal_interval_seconds,canonical_unit_min,canonical_unit_max)
      SELECT 2,'meter',metric,date_bin(INTERVAL '1 day',bucket,TIMESTAMPTZ '1970-01-01'),bucket,seconds,3,'real',1,
        count(*),sum(value),min(value),max(value),min(observed_at),'tp-link',min(value),
        max(observed_at),'tp-link',max(value),max(value)-min(value),max(value)-min(value),
        1000 * EXTRACT(EPOCH FROM (max(observed_at)-min(observed_at))),
        EXTRACT(EPOCH FROM (max(observed_at)-min(observed_at))),
        CASE WHEN count(*) > 1 THEN 300 ELSE 0 END,min(canonical_unit),max(canonical_unit)
      FROM (SELECT sample.*, seconds,
        date_bin(make_interval(secs=>seconds),observed_at,TIMESTAMPTZ '1970-01-01') bucket
        FROM telemetry.measurement_samples sample CROSS JOIN (VALUES (60),(900),(3600)) widths(seconds)) samples
      GROUP BY metric,bucket,seconds;
      INSERT INTO telemetry.measurement_ordered_rollup_generations (sensor_id,metric,day_start,current_seq,synced_seq)
        SELECT DISTINCT sensor_id,metric,day_start,1,1 FROM telemetry.measurement_ordered_rollups;
      INSERT INTO telemetry.measurement_ordered_rollup_dirty
        (sensor_id,metric,day_start,bucket_seconds,quality_mask,source_scope,current_seq,clean_seq)
        SELECT DISTINCT sensor_id,metric,day_start,bucket_seconds,quality_mask,source_scope,1,1
        FROM telemetry.measurement_ordered_rollups;`);
  }, 30_000);
  afterAll(async () => { await db.close(); });

  it.each([
    ["2026-09-01T00:05:00Z", "2026-09-02T00:07:00Z"],
    ["2026-09-02T00:01:00Z", "2026-09-02T00:04:00Z"],
    ["2026-09-01T00:05:00Z", "2026-09-01T00:07:00Z"],
    ["2026-09-01T00:00:00Z", "2026-09-01T00:15:00Z"],
    ["2026-07-01T00:02:00Z", "2026-09-02T00:07:00Z"],
  ])("reads each raw edge once for %s to %s", async (from, to) => {
    const today = Date.parse("2026-09-02T00:00:00Z");
    const sql = orderedAnalyticsSql("telemetry").replaceAll("clock_timestamp()", "TIMESTAMPTZ '2026-09-02T12:00:00Z'");
    const prefix = sql.slice(0, sql.indexOf("), edge_and_current_deduplicated AS ("));
    const args = [JSON.stringify([{ sensor_id: "meter", metric: "power", aggregation: "time_weighted_mean" }]),
      from, to, ["good", "estimated"], "15 minutes", true, 3, 900];
    const actual = (await db.query<{ observed_at: Date }>(prefix + `) SELECT observed_at
      FROM edge_and_current_bucketed WHERE $5::INTERVAL IS NOT NULL AND $7::SMALLINT IS NOT NULL
      ORDER BY observed_at`, args)).rows.map(row => row.observed_at.getTime());
    const fullFrom = Math.ceil(Date.parse(from) / 900000) * 900000;
    const fullTo = Math.floor(Date.parse(to) / 900000) * 900000;
    const expected = (await db.query<{ observed_at: Date }>(`SELECT observed_at FROM telemetry.measurement_samples
      WHERE sensor_id='meter' AND metric='power' AND observed_at >= $1 AND observed_at < $2 ORDER BY observed_at`,
    [from, to])).rows.map(row => row.observed_at.getTime())
      .filter(at => at < fullFrom || at >= fullTo || at >= today);
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(actual.length);
  });

  it.each(["power", "energy"] as const)("keeps exact %s costs with hourly, quarter, minute and raw price edges", async metric => {
    const from = "2026-08-01T00:02:15Z";
    const to = "2026-10-01T00:02:45Z";
    const args = ["meter",from,to,"property",true,metric];
    const sql = measurementCostRollupSql("telemetry", metric);
    const historical = sql.replaceAll("clock_timestamp()", "TIMESTAMPTZ '2026-10-02T00:00:00Z'");
    const raw = sql.replaceAll("clock_timestamp()", "TIMESTAMPTZ '2026-08-01T00:00:00Z'");
    const result = (await db.query<Record<string, unknown>>(historical,args)).rows[0]!;
    const reference = (await db.query<Record<string, unknown>>(raw,args)).rows[0]!;
    expect(result.coverage_complete).toBe(true);
    for (const field of ["consumption_kwh","priced_consumption_kwh","cost_eur","total_duration_ms","priced_duration_ms"]) {
      expect(Number(result[field]), field).toBeCloseTo(Number(reference[field]),6);
    }
    const stop = Date.parse(metric === "power" ? to : "2026-10-01T00:00:00Z");
    expect(Number(result.consumption_kwh)).toBeCloseTo((stop-Date.parse(from))/3600000,6);
    const prices = (await db.query<{ starts_at: Date; ends_at: Date; raw_price_cents_per_kwh: number }>(
      "SELECT starts_at,ends_at,raw_price_cents_per_kwh FROM telemetry.electricity_price_samples WHERE property_id='property'",
    )).rows;
    let expectedCost = 0;
    let pricedKwh = 0;
    for (const price of prices) {
      const end = price.ends_at.getTime();
      const edge = Math.floor((end+1000)/60000)*60000;
      const hours = Math.max(0,Math.min(stop,edge>end ? edge:end)-Math.max(Date.parse(from),price.starts_at.getTime()))/3600000;
      pricedKwh += hours;
      // The stored margin snapshot (2 c/kWh) is ignored: the SQL prices at the raw spot price.
      expectedCost += hours*price.raw_price_cents_per_kwh/100;
    }
    expect(Number(result.priced_consumption_kwh)).toBeCloseTo(pricedKwh,6);
    expect(Number(result.cost_eur)).toBeCloseTo(expectedCost,6);
    // Hourly rows add up to the totals, and the rollup plan agrees with the raw plan hour by hour.
    const hourly = (row: Record<string, unknown>) => row.hourly as number[][];
    const column = (rows: number[][], index: number) => rows.reduce((total, row) => total + Number(row[index]), 0);
    expect(column(hourly(result), 1)).toBeCloseTo(Number(result.consumption_kwh), 6);
    expect(column(hourly(result), 2)).toBeCloseTo(Number(result.priced_consumption_kwh), 6);
    expect(column(hourly(result), 3) / 100).toBeCloseTo(Number(result.cost_eur), 6);
    const referenceHours = new Map(hourly(reference).map((row) => [Number(row[0]), row]));
    expect(hourly(result)).toHaveLength(referenceHours.size);
    for (const row of hourly(result)) {
      const match = referenceHours.get(Number(row[0]));
      expect(match, String(row[0])).toBeDefined();
      for (const index of [1, 2, 3]) expect(Number(row[index])).toBeCloseTo(Number(match![index]), 6);
    }
    // Stale generation metadata must still prevent a result claiming completeness.
    await db.exec("UPDATE telemetry.measurement_ordered_rollup_dirty SET clean_seq=0 WHERE day_start=TIMESTAMPTZ '2026-09-10' AND bucket_seconds=3600");
    expect((await db.query<{ coverage_complete: boolean }>(historical,args)).rows[0]?.coverage_complete).toBe(false);
    await db.exec("UPDATE telemetry.measurement_ordered_rollup_dirty SET clean_seq=1");
  }, 30_000);
});
