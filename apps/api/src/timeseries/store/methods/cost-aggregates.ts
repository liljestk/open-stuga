import { hourlyUsageFromRows } from "../../../electricity/hourly-usage.js";
import type { QueryResultRow } from "pg";
import type { EnergyCostAggregateQuery, EnergyCostAggregateRecord, MeasurementAnalyticsSeriesQuery, PowerCostAggregateQuery } from "../../types.js";
import { RollupsMaterializingError } from "../../read-support.js";
import { EnergyCostAggregateRow } from "../support/row-types.js";
import { timestamp } from "../support/query-values.js";
import { registerTimeseriesStoreMethods, timeseriesStoreState, type TimeseriesStoreInternals } from "../core.js";
import { measurementCostRollupRequirementsSql, measurementCostRollupSql } from "../measurement-cost-rollup-sql.js";
import { hasModeScopedMeasurementIdentity } from "../measurement-identity.js";

const DAY_MS = 86_400_000;

interface CostRollupRequirementRow extends QueryResultRow {
  day_start: string | Date;
  bucket_seconds: string | number;
  ready: boolean;
}

/**
 * The active day's sealed quarter states only shorten the raw tail, so a
 * reader asks for them to be kept current but never waits for them.
 */
async function enqueueActiveDayStates(
  store: TimeseriesStoreInternals,
  series: readonly MeasurementAnalyticsSeriesQuery[],
  query: EnergyCostAggregateQuery,
): Promise<void> {
  const activeDayStart = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  if (Date.parse(query.to) <= activeDayStart) return;
  await store.enqueueMeasurementOrderedRollups(
    series,
    new Date(Math.max(Date.parse(query.from), activeDayStart)).toISOString(),
    query.to,
    3,
    query.excludeSynthetic === true ? "real" : "all",
    900,
    query,
  );
}

async function prepareCostStates(
  store: TimeseriesStoreInternals,
  { query, metric, parameters, modeScoped }: {
    query: EnergyCostAggregateQuery;
    metric: "energy" | "power";
    parameters: (string | boolean)[];
    modeScoped: boolean;
  },
): Promise<boolean> {
  const series = [{
    sensorId: query.sensorId,
    metric,
    aggregation: metric === "energy" ? "delta" as const : "time_weighted_mean" as const,
  }];
  const requirements = await store.__query<CostRollupRequirementRow>(
    measurementCostRollupRequirementsSql(store.schema, modeScoped),
    parameters,
    query,
  );
  const byBucket = new Map<60 | 900 | 3600, string[]>();
  for (const row of requirements.rows) {
    const bucketSeconds = Number(row.bucket_seconds);
    if (bucketSeconds !== 60 && bucketSeconds !== 900 && bucketSeconds !== 3600) {
      throw new Error("Telemetry cost planner returned an invalid ordered-state resolution");
    }
    const days = byBucket.get(bucketSeconds) ?? [];
    days.push(new Date(row.day_start).toISOString());
    byBucket.set(bucketSeconds, days);
  }
  for (const bucketSeconds of [3600, 900, 60] as const) {
    const days = byBucket.get(bucketSeconds);
    if (!days?.length) continue;
    await store.enqueueMeasurementOrderedRollups(
      series,
      query.from,
      query.to,
      3,
      query.excludeSynthetic === true ? "real" : "all",
      bucketSeconds,
      query,
      days,
    );
  }
  await enqueueActiveDayStates(store, series, query);
  return requirements.rows.every((row) => row.ready);
}

async function orderedCostAggregate(
  store: TimeseriesStoreInternals,
  query: EnergyCostAggregateQuery,
  metric: "energy" | "power",
): Promise<EnergyCostAggregateRecord> {
  const parameters = [query.sensorId, query.from, query.to, query.propertyId, Boolean(query.excludeSynthetic), metric];
  const modeScoped = await hasModeScopedMeasurementIdentity(store, query);
  if (query.dataMode !== undefined) {
    if (!modeScoped) throw new Error("Verified electricity cost requires prepared archive storage");
    const result = await store.__query<EnergyCostAggregateRow>(
      measurementCostRollupSql(store.schema, metric, "verified-raw"), [...parameters, query.dataMode], query,
    );
    return { ...costAggregateFromRow(result.rows[0]), dataMode: query.dataMode };
  }
  const ready = await prepareCostStates(store, { query, metric, parameters, modeScoped });
  if (!ready && !modeScoped) throw new RollupsMaterializingError();
  const source = modeScoped ? (ready ? "canonical-cache" : "canonical-raw") : "legacy-cache";
  let result = await store.__query<EnergyCostAggregateRow>(
    measurementCostRollupSql(store.schema, metric, source),
    parameters,
    query,
  );
  // A concurrent write can invalidate the variant after the planning query.
  if (source === "canonical-cache" && result.rows[0]?.coverage_complete !== true) {
    result = await store.__query<EnergyCostAggregateRow>(
      measurementCostRollupSql(store.schema, metric, "canonical-raw"),
      parameters,
      query,
    );
  }
  return costAggregateFromRow(result.rows[0]);
}

function costAggregateFromRow(row: EnergyCostAggregateRow | undefined): EnergyCostAggregateRecord {
  if (!row || row.coverage_complete !== true) {
    throw new RollupsMaterializingError();
  }
  return {
    deltaCount: Number(row.delta_count ?? 0),
    consumptionKwh: Number(row.consumption_kwh ?? 0),
    pricedConsumptionKwh: Number(row.priced_consumption_kwh ?? 0),
    spotCostEur: Number(row.cost_eur ?? 0),
    hourly: hourlyUsageFromRows(row.hourly),
    totalDurationMs: Number(row.total_duration_ms ?? 0),
    pricedDurationMs: Number(row.priced_duration_ms ?? 0),
    maximumIntervalDurationMs: Number(row.maximum_interval_duration_ms ?? 0),
    coverageFrom: row.coverage_from === null ? null : timestamp(row.coverage_from),
    coverageUntil: row.coverage_until === null ? null : timestamp(row.coverage_until),
  };
}

declare module "../core.js" {
  interface TimeseriesStoreInternals {
    energyCostAggregate(query: EnergyCostAggregateQuery): Promise<EnergyCostAggregateRecord>;
    powerCostAggregate(query: PowerCostAggregateQuery): Promise<EnergyCostAggregateRecord>;
  }

  interface TimeseriesStoreCore {
    energyCostAggregate(query: EnergyCostAggregateQuery): Promise<EnergyCostAggregateRecord>;
    powerCostAggregate(query: PowerCostAggregateQuery): Promise<EnergyCostAggregateRecord>;
  }
}

registerTimeseriesStoreMethods({
  async energyCostAggregate(
    this: TimeseriesStoreInternals,
    query: EnergyCostAggregateQuery,
  ): Promise<EnergyCostAggregateRecord> {
      return this[timeseriesStoreState].costWorkLimiter.run(
        "energy-cost-rollup",
        () => orderedCostAggregate(this, query, "energy"),
        query.signal,
      );
    },
  async powerCostAggregate(
    this: TimeseriesStoreInternals,
    query: PowerCostAggregateQuery,
  ): Promise<EnergyCostAggregateRecord> {
      return this[timeseriesStoreState].costWorkLimiter.run(
        "power-cost-rollup",
        () => orderedCostAggregate(this, query, "power"),
        query.signal,
      );
    },
});
