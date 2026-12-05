import type { PoolClient } from "pg";
import { createCanonicalCollisionsSql, reconcileCanonicalCollisionsSql } from "../canonical-aggregate-collisions.js";
import {
  buildMeasurementAnalyticsAggregateSql,
  MEASUREMENT_ANALYTICS_BUCKETS,
  MEASUREMENT_BUCKETS,
  measurementAnalyticsAggregateName,
  measurementAggregateName,
  qualifiedName,
  quoteIdentifier,
  type MeasurementAnalyticsBaseBucket,
} from "../../schema.js";
import type { AggregateRefreshQuery, QueryControl } from "../../types.js";
import type { ExtensionRow } from "../support/row-types.js";
import { abortError, timestamp } from "../support/query-values.js";
import { registerTimeseriesStoreMethods, type TimeseriesStoreInternals } from "../core.js";
import { postgresErrorCode } from "./connection.js";
import { hasModeScopedMeasurementIdentity } from "../measurement-identity.js";
import {
  certifiedDayWindowsSql, freshnessReady, measurementAggregateFreshnessSql, measurementFreshnessRelations,
  requestedFullUtcDaysSql, type MaterializedMeasurementScope,
} from "../measurement-aggregate-freshness.js";

type MaterializedRefresh = Extract<AggregateRefreshQuery, { scope: MaterializedMeasurementScope }>;
type MaterializedRefreshSession = MaterializedRefresh & { client: PoolClient };
type CanonicalWindow = QueryControl & { from: string; to: string };

interface FreshnessSnapshotRow {
  day_start: string;
  revision: string;
  generation: string;
  delete_epoch: string;
}

const analyticsBuckets = Object.keys(MEASUREMENT_ANALYTICS_BUCKETS) as MeasurementAnalyticsBaseBucket[];
const UTC_DAY_MS = 86_400_000;

async function refreshContinuousAggregate(
  store: TimeseriesStoreInternals,
  aggregate: string,
  query: AggregateRefreshQuery,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await store.__query(
        `CALL refresh_continuous_aggregate($1::REGCLASS, $2::TIMESTAMPTZ, $3::TIMESTAMPTZ${query.scope === "canonical" ? ", force => TRUE" : ""})`,
        [qualifiedName(store.schema, aggregate), query.from ?? null, query.to ?? null],
        query,
      );
      return;
    } catch (error) {
      if (postgresErrorCode(error) !== "55P03" || attempt >= 6) throw error;
      await new Promise<void>((resolve, reject) => {
        const finish = (): void => {
          query.signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = (): void => {
          clearTimeout(timer);
          reject(abortError(query.signal!));
        };
        const timer = setTimeout(finish, Math.min(2_000, 100 * 2 ** attempt));
        timer.unref();
        query.signal?.addEventListener("abort", cancel, { once: true });
      });
    }
  }
}

async function prepareFreshness(store: TimeseriesStoreInternals, query: MaterializedRefreshSession): Promise<FreshnessSnapshotRow[]> {
  const { days, epoch } = measurementFreshnessRelations(store.schema, query.scope);
  const generation = qualifiedName(store.schema, "stugu_archive_generation");
  if (!await freshnessReady(store, query, { scope: query.scope })) {
    await store.__query(measurementAggregateFreshnessSql(store.schema, query.scope), [], query);
  }

  // The conflict write waits for any earlier mutation of a covered day.
  // Separate statements make its committed revision visible to the snapshot.
  await store.__query(`INSERT INTO ${days} (day_start) ${requestedFullUtcDaysSql}
    ORDER BY day_start ON CONFLICT (day_start) DO UPDATE SET archive_generation = NULL`, [query.from, query.to], query);
  return (await store.__query<FreshnessSnapshotRow>(`WITH requested_days AS (${requestedFullUtcDaysSql})
    SELECT to_char(day_start, 'YYYY-MM-DD') AS day_start, day.revision, archive.generation, epoch.revision AS delete_epoch
    FROM ${days} day JOIN requested_days USING (day_start)
    JOIN ${generation} archive ON archive.id = 1 JOIN ${epoch} epoch ON epoch.id = 1`,
  [query.from, query.to], query)).rows;
}

async function publishFreshness(store: TimeseriesStoreInternals, input: {
  query: MaterializedRefreshSession; snapshot: FreshnessSnapshotRow[];
}): Promise<void> {
  if (input.snapshot.length === 0) return;
  const { days, epoch } = measurementFreshnessRelations(store.schema, input.query.scope);
  const generation = qualifiedName(store.schema, "stugu_archive_generation");
  await store.__query(`UPDATE ${days} AS day SET archive_generation = snapshot.generation, delete_epoch = snapshot.delete_epoch
    FROM jsonb_to_recordset($1::JSONB) AS snapshot(day_start DATE, revision UUID, generation UUID, delete_epoch UUID)
    JOIN ${generation} AS current ON current.id = 1 AND current.generation = snapshot.generation
    JOIN ${epoch} AS epoch ON epoch.id = 1 AND epoch.revision = snapshot.delete_epoch
    WHERE day.day_start = snapshot.day_start AND day.revision = snapshot.revision`,
  [JSON.stringify(input.snapshot)], input.query);
}

async function refreshMaterializedWindows(store: TimeseriesStoreInternals, query: MaterializedRefreshSession): Promise<number> {
  const { scope } = query;
  // Timescale refreshes whole buckets. Expand a caller's range to cover both edges.
  for (const bucket of analyticsBuckets) {
    query.signal?.throwIfAborted();
    const name = measurementAnalyticsAggregateName(bucket, scope);
    if (!await store.__isContinuousAggregate(name, query)) {
      await store.__query(buildMeasurementAnalyticsAggregateSql(store.schema, bucket, scope), [], query);
      if (!await store.__isContinuousAggregate(name, query)) {
        throw new Error(`Could not provision ${scope} telemetry aggregate ${name}`);
      }
    }
    const indexColumns = scope === "verified" ? "sensor_id, metric, data_mode, bucket_start DESC" : "sensor_id, metric, bucket_start DESC";
    const indexSuffix = scope === "verified" ? "series_mode_idx" : "series_idx";
    await store.__query(`CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`${name}_${indexSuffix}`)}
      ON ${qualifiedName(store.schema, name)} (${indexColumns})`, [], query);
    const bounds = await store.__query<{ from: string | Date; to: string | Date }>(`SELECT
      date_bin($3::INTERVAL, $1::TIMESTAMPTZ AT TIME ZONE 'UTC',
        TIMESTAMP '1970-01-01 00:00:00') AT TIME ZONE 'UTC' AS "from",
      (date_bin($3::INTERVAL, ($2::TIMESTAMPTZ AT TIME ZONE 'UTC') - INTERVAL '1 microsecond',
        TIMESTAMP '1970-01-01 00:00:00') + $3::INTERVAL) AT TIME ZONE 'UTC' AS "to"`,
      [query.from, query.to, MEASUREMENT_ANALYTICS_BUCKETS[bucket].interval], query);
    const window = bounds.rows[0]!;
    await refreshContinuousAggregate(store, name, {
      ...query, from: timestamp(window.from), to: timestamp(window.to),
    });
  }
  return analyticsBuckets.length;
}

async function refreshMaterializedAggregates(store: TimeseriesStoreInternals, query: MaterializedRefresh): Promise<number> {
  const client = await store.__connect(query.signal);
  try {
    const session = { ...query, client };
    // A session lock covers the independent Timescale refresh transactions.
    await store.__query("SELECT pg_advisory_lock(hashtextextended($1, 0))",
      [`stugu:${query.scope}-aggregate-refresh:${store.schema}`], session);
    const snapshot = await prepareFreshness(store, session);
    if (query.scope === "canonical") {
      await store.__query(createCanonicalCollisionsSql(store.schema), [], session);
      // A collision-only change does not invalidate the Timescale view. The
      // forced refresh follows reconciliation while the days are uncertified.
      await store.__query(reconcileCanonicalCollisionsSql(store.schema), [query.from, query.to], session);
    }
    const refreshed = await refreshMaterializedWindows(store, session);
    await publishFreshness(store, { query: session, snapshot });
    return refreshed;
  } finally {
    // Closing the session releases the lock even after a cancelled command.
    client.release(true);
  }
}

async function nextMaterializedDay(store: TimeseriesStoreInternals, scope: MaterializedMeasurementScope, control: QueryControl): Promise<string> {
  const { days, epoch } = measurementFreshnessRelations(store.schema, scope);
  const archive = qualifiedName(store.schema, "stugu_archive_generation");
  const today = "(clock_timestamp() AT TIME ZONE 'UTC')::DATE";
  const yesterday = `SELECT ${today} - 1 AS day_start`;
  const canonical = scope === "canonical";
  const historicalDays = canonical ? `UNION
      SELECT chunk.first_day + offset_day FROM (
        SELECT (range_start AT TIME ZONE 'UTC')::DATE AS first_day,
          LEAST(${today} - 1, ((range_end AT TIME ZONE 'UTC') - INTERVAL '1 microsecond')::DATE) AS last_day
        FROM timescaledb_information.chunks WHERE hypertable_schema = $1 AND hypertable_name = 'measurement_samples'
          AND range_start IS NOT NULL
      ) chunk CROSS JOIN LATERAL generate_series(0, chunk.last_day - chunk.first_day) AS offset_day` : "";
  const ready = await freshnessReady(store, control, { scope });
  const latest = ready
    ? `SELECT candidate.day_start
      FROM (SELECT day_start FROM ${days} WHERE day_start < ${today} UNION ${yesterday} ${historicalDays}) candidate
      LEFT JOIN ${days} day USING (day_start)
      CROSS JOIN ${archive} archive CROSS JOIN ${epoch} epoch
      WHERE archive.id = 1 AND epoch.id = 1 AND (
        day.archive_generation IS DISTINCT FROM archive.generation OR day.delete_epoch IS DISTINCT FROM epoch.revision
      ) ORDER BY candidate.day_start DESC LIMIT 1`
    : yesterday;
  const result = await store.__query<{ day: string }>(
    `SELECT to_char(day_start, 'YYYY-MM-DD') AS day FROM (${latest}) selected`, ready && canonical ? [store.schema] : [], control,
  );
  return result.rows[0]?.day ?? "";
}

async function refreshNextDay(store: TimeseriesStoreInternals, scope: MaterializedMeasurementScope, control: QueryControl): Promise<boolean> {
  const day = await nextMaterializedDay(store, scope, control);
  if (!day) return false;
  const from = `${day}T00:00:00.000Z`;
  const to = new Date(Date.parse(from) + UTC_DAY_MS).toISOString();
  return (await store.refreshMeasurementAggregates({ ...control, scope, from, to })) > 0;
}

function validateMaterializedRange(query: CanonicalWindow, scope: MaterializedMeasurementScope): void {
  const from = Date.parse(query.from);
  const to = Date.parse(query.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new RangeError("Certified aggregate refresh requires a finite, increasing range");
  }
  if (scope === "canonical" && (from % UTC_DAY_MS !== 0 || to % UTC_DAY_MS !== 0)) {
    throw new RangeError("Canonical aggregate refresh requires complete UTC days");
  }
}

declare module "../core.js" {
  interface TimeseriesStoreInternals {
    refreshMeasurementAggregates(query?: AggregateRefreshQuery): Promise<number>;
    refreshNextVerifiedMeasurementDay(control?: QueryControl): Promise<boolean>;
    refreshNextCanonicalMeasurementDay(control?: QueryControl): Promise<boolean>;
    countCertifiedCanonicalMeasurementDays(query: CanonicalWindow): Promise<number>;
  }

  interface TimeseriesStoreCore {
    refreshMeasurementAggregates(query?: AggregateRefreshQuery): Promise<number>;
    refreshNextVerifiedMeasurementDay(control?: QueryControl): Promise<boolean>;
    refreshNextCanonicalMeasurementDay(control?: QueryControl): Promise<boolean>;
    countCertifiedCanonicalMeasurementDays(query: CanonicalWindow): Promise<number>;
  }
}

registerTimeseriesStoreMethods({
  async refreshNextVerifiedMeasurementDay(this: TimeseriesStoreInternals, control: QueryControl = {}): Promise<boolean> {
    return refreshNextDay(this, "verified", control);
  },
  async refreshNextCanonicalMeasurementDay(this: TimeseriesStoreInternals, control: QueryControl = {}): Promise<boolean> {
    return await hasModeScopedMeasurementIdentity(this, control) && refreshNextDay(this, "canonical", control);
  },
  async countCertifiedCanonicalMeasurementDays(this: TimeseriesStoreInternals, query: CanonicalWindow): Promise<number> {
    validateMaterializedRange(query, "canonical");
    if (!await hasModeScopedMeasurementIdentity(this, query) || !await freshnessReady(this, query, { scope: "canonical" })) return 0;
    for (const bucket of analyticsBuckets) {
      if (!await this.__isContinuousAggregate(measurementAnalyticsAggregateName(bucket, "canonical"), query)) return 0;
    }
    const windows = certifiedDayWindowsSql(this.schema, { scope: "canonical", from: "$1::TIMESTAMPTZ", until: "$2::TIMESTAMPTZ" });
    const result = await this.__query<{ count: number }>(`WITH ${windows} SELECT count(*)::INT AS count FROM fresh_days`, [query.from, query.to], query);
    return result.rows[0]?.count ?? 0;
  },
  /** Refresh compatibility rollups or explicitly prepare and refresh certified aggregates. */
  async refreshMeasurementAggregates(this: TimeseriesStoreInternals, query: AggregateRefreshQuery = {}): Promise<number> {
    if (query.scope === "verified" || query.scope === "canonical") {
      validateMaterializedRange(query, query.scope);
    }
    const extension = await this.__query<ExtensionRow>(`SELECT (
      SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'
    ) AS timescale_version`, [], query);
    if (!extension.rows[0]?.timescale_version) return 0;
    if (query.scope === "canonical" && !await hasModeScopedMeasurementIdentity(this, query)) return 0;
    if (query.scope === "verified" || query.scope === "canonical") return refreshMaterializedAggregates(this, query);

    const aggregates = [
      ...(Object.keys(MEASUREMENT_BUCKETS) as Array<keyof typeof MEASUREMENT_BUCKETS>).map(measurementAggregateName),
      ...analyticsBuckets.map((bucket) => measurementAnalyticsAggregateName(bucket)),
    ];
    let refreshed = 0;
    for (const name of aggregates) {
      if (!await this.__isContinuousAggregate(name, query)) continue;
      await refreshContinuousAggregate(this, name, query);
      refreshed += 1;
    }
    return refreshed;
  },
});
