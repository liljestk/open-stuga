import type { QueryResultRow } from "pg";
import type { DataMode } from "@climate-twin/contracts";
import { MEASUREMENT_ANALYTICS_BUCKETS, MEASUREMENT_BUCKETS, measurementAnalyticsAggregateName, qualifiedName, type MeasurementAnalyticsBaseBucket } from "../../schema.js";
import type { ArchiveMeasurementCoverageRecord, MeasurementBucketQuery, MeasurementBucketRecord, MeasurementCoverageQuery, MeasurementGapQuery, MeasurementGapRecord, MeasurementHistoryBucketedQuery, MeasurementHistoryQuery, MeasurementSampleRecord, MeasurementWindowQuery, ThermalMeasurementHistoryQuery, QueryControl } from "../../types.js";
import { LatestMeasurementFilter, MeasurementBucketRow, MeasurementCoverageRow, MeasurementRow, SqlValue } from "../support/row-types.js";
import { MAX_HISTORY_LIMIT, MAX_MEASUREMENT_WINDOW_LIMIT } from "../support/store-limits.js";
import { measurementBucketFromRow, measurementFromRow } from "../support/row-mappers.js";
import { positiveInteger, timestamp } from "../support/query-values.js";
import { registerTimeseriesStoreMethods, timeseriesStoreState, type TimeseriesStoreInternals } from "../core.js";
import { aggregateBucketedHistorySql, bucketedHistoryBase, rawBucketedHistorySql } from "../measurement-history-bucketed-sql.js";
import { archiveMeasurementReadSource, hasModeScopedMeasurementIdentity } from "../measurement-identity.js";
import { freshnessReady, type CompatibilityAggregateSource } from "../measurement-aggregate-freshness.js";
import { postgresErrorCode } from "./connection.js";
import { thermalHistorySql } from "../thermal-history-sql.js";
import { fixedMeasurementBucketsSql } from "../fixed-measurement-buckets-sql.js";

interface MeasurementGapRow {
  started_at: string | Date;
  ended_at: string | Date;
  duration_ms: string | number;
}

interface ThermalMeasurementRow extends QueryResultRow {
  data_mode?: DataMode;
  sensor_id: string;
  metric: string;
  value: number | null;
  canonical_unit: string | null;
  observed_at: string | Date | null;
  source: string | null;
  quality: string | null;
  metadata: Readonly<Record<string, unknown>> | null;
  coverage_complete: boolean;
}

async function cachedBucketedHistory(store: TimeseriesStoreInternals, { query, values }: {
  query: MeasurementHistoryBucketedQuery;
  values: readonly SqlValue[];
}): Promise<MeasurementRow[] | null> {
  // Continuous aggregates do not carry the latest sample's metadata.
  const base = query.includeMetadata === false ? bucketedHistoryBase(query.bucketSeconds) : null;
  if (!base) return null;
  const canonical = await hasModeScopedMeasurementIdentity(store, query);
  const readable = canonical
    ? Date.parse(query.to) - Date.parse(query.from) >= 86_400_000 && await freshnessReady(store, query, {
      scope: "canonical", aggregate: measurementAnalyticsAggregateName(base, "canonical"),
    })
    : await store.__analyticsAggregateReadable(base, query);
  if (!readable) return null;
  try {
    const sql = aggregateBucketedHistorySql(store.schema, base, { excludeSynthetic: query.excludeSynthetic === true, canonical });
    return (await store.__query<MeasurementRow>(
      sql, canonical ? values : [...values, MEASUREMENT_ANALYTICS_BUCKETS[base].interval], query,
    )).rows;
  } catch (error) {
    if (!canonical || postgresErrorCode(error) !== "42P01") throw error;
    return null;
  }
}

async function readCompatibilityAggregate<Row>(store: TimeseriesStoreInternals, {
  query, base, read, minimumCacheRangeMs = 0,
}: {
  query: QueryControl & { from: string; to: string };
  base: MeasurementAnalyticsBaseBucket;
  read: (source: CompatibilityAggregateSource) => Promise<Row>;
  minimumCacheRangeMs?: number;
}): Promise<Row> {
  if (!await hasModeScopedMeasurementIdentity(store, query)) return read("legacy");
  if (Date.parse(query.to) - Date.parse(query.from) >= minimumCacheRangeMs && await freshnessReady(store, query, {
    scope: "canonical", aggregate: measurementAnalyticsAggregateName(base, "canonical"),
  })) {
    try {
      return await read("canonical-cached");
    } catch (error) {
      if (postgresErrorCode(error) !== "42P01") throw error;
    }
  }
  return read("canonical-raw");
}

async function readVerifiedThermalHistory(store: TimeseriesStoreInternals, {
  query, base, values, dataMode,
}: {
  query: ThermalMeasurementHistoryQuery;
  base: MeasurementAnalyticsBaseBucket;
  values: readonly SqlValue[];
  dataMode: DataMode;
}) {
  const scope = "verified";
  const read = (source: "raw" | "cached") => store.__query<ThermalMeasurementRow>(
    thermalHistorySql(store.schema, { base, source, scope }), [...values, dataMode], query,
  );
  if (Date.parse(query.to) - Date.parse(query.from) >= 86_400_000 && await freshnessReady(store, query, {
    scope, aggregate: measurementAnalyticsAggregateName(base, scope),
  })) {
    try {
      return await read("cached");
    } catch (error) {
      if (postgresErrorCode(error) !== "42P01") throw error;
    }
  }
  return read("raw");
}

declare module "../core.js" {
  interface TimeseriesStoreInternals {
    latestMeasurementSample(sensorId: string, metric: string, control?: QueryControl): Promise<MeasurementSampleRecord | null>;
    latestMeasurementSamples(filter?: LatestMeasurementFilter): Promise<MeasurementSampleRecord[]>;
    measurementHistory(query: MeasurementHistoryQuery): Promise<MeasurementSampleRecord[]>;
    measurementHistoryBucketed(query: MeasurementHistoryBucketedQuery): Promise<MeasurementSampleRecord[]>;
    __analyticsAggregateReadable(base: MeasurementAnalyticsBaseBucket, control: QueryControl): Promise<boolean>;
    measurementSampleGaps(query: MeasurementGapQuery): Promise<MeasurementGapRecord[]>;
    thermalMeasurementHistory(query: ThermalMeasurementHistoryQuery): Promise<MeasurementSampleRecord[]>;
    measurementWindow(query: MeasurementWindowQuery): Promise<MeasurementSampleRecord[]>;
    measurementCoverage(query: MeasurementCoverageQuery): Promise<ArchiveMeasurementCoverageRecord[]>;
    measurementBuckets(query: MeasurementBucketQuery): Promise<MeasurementBucketRecord[]>;
  }

  interface TimeseriesStoreCore {
    latestMeasurementSample(sensorId: string, metric: string, control?: QueryControl): Promise<MeasurementSampleRecord | null>;
    latestMeasurementSamples(filter?: LatestMeasurementFilter): Promise<MeasurementSampleRecord[]>;
    measurementHistory(query: MeasurementHistoryQuery): Promise<MeasurementSampleRecord[]>;
    measurementHistoryBucketed(query: MeasurementHistoryBucketedQuery): Promise<MeasurementSampleRecord[]>;
    measurementSampleGaps(query: MeasurementGapQuery): Promise<MeasurementGapRecord[]>;
    thermalMeasurementHistory(query: ThermalMeasurementHistoryQuery): Promise<MeasurementSampleRecord[]>;
    measurementWindow(query: MeasurementWindowQuery): Promise<MeasurementSampleRecord[]>;
    measurementCoverage(query: MeasurementCoverageQuery): Promise<ArchiveMeasurementCoverageRecord[]>;
    measurementBuckets(query: MeasurementBucketQuery): Promise<MeasurementBucketRecord[]>;
  }
}

registerTimeseriesStoreMethods({
  async latestMeasurementSample(this: TimeseriesStoreInternals,
      sensorId: string,
      metric: string,
      control: QueryControl = {},
    ): Promise<MeasurementSampleRecord | null> {
      const result = await this.__query<MeasurementRow>(`SELECT sensor_id, metric, value, canonical_unit,
          observed_at, source, quality, metadata
        FROM ${await archiveMeasurementReadSource(this, control)}
        WHERE sensor_id = $1 AND metric = $2
        ORDER BY observed_at DESC, ingested_at DESC, source DESC
        LIMIT 1`, [sensorId, metric], control);
      return result.rows[0] ? measurementFromRow(result.rows[0]) : null;
    },
  async latestMeasurementSamples(this: TimeseriesStoreInternals, filter: LatestMeasurementFilter = {}): Promise<MeasurementSampleRecord[]> {
      if (filter.sensorIds?.length === 0) return [];
      const where: string[] = [];
      const values: SqlValue[] = [];
      if (filter.sensorIds) {
        values.push([...filter.sensorIds]);
        where.push(`sensor_id = ANY($${values.length}::TEXT[])`);
      }
      if (filter.metric !== undefined) {
        values.push(filter.metric);
        where.push(`metric = $${values.length}`);
      }
      const result = await this.__query<MeasurementRow>(`SELECT DISTINCT ON (sensor_id, metric)
          sensor_id, metric, value, canonical_unit, observed_at, source, quality, metadata
        FROM ${await archiveMeasurementReadSource(this, filter)}
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY sensor_id, metric, observed_at DESC, ingested_at DESC, source DESC`, values, filter);
      return result.rows.map(measurementFromRow);
    },
  async measurementHistory(this: TimeseriesStoreInternals, query: MeasurementHistoryQuery): Promise<MeasurementSampleRecord[]> {
      const limit = positiveInteger(query.limit, 20_000, MAX_HISTORY_LIMIT);
      const values: SqlValue[] = [query.sensorId, query.metric, query.from, query.to];
      let cursor = "";
      if (query.before) {
        values.push(query.before.timestamp, query.before.source);
        cursor = `AND (observed_at, source) < ($${values.length - 1}::TIMESTAMPTZ, $${values.length}::TEXT)`;
      }
      values.push(limit);
      const result = await this.__query<MeasurementRow>(`SELECT sensor_id, metric, value, canonical_unit,
          observed_at, source, quality, metadata
        FROM (
          SELECT sensor_id, metric, value, canonical_unit, observed_at, source, quality, metadata, ingested_at
          FROM ${await archiveMeasurementReadSource(this, query)}
          WHERE sensor_id = $1 AND metric = $2 AND observed_at >= $3::TIMESTAMPTZ AND observed_at <= $4::TIMESTAMPTZ
            ${cursor}
          ORDER BY observed_at DESC, source DESC
          LIMIT $${values.length}
        ) recent
        ORDER BY observed_at ASC, source ASC`, values, query);
      return result.rows.map(measurementFromRow);
    },
  async measurementHistoryBucketed(
    this: TimeseriesStoreInternals,
    query: MeasurementHistoryBucketedQuery,
  ): Promise<MeasurementSampleRecord[]> {
      const limit = positiveInteger(query.limit, 20_000, MAX_HISTORY_LIMIT);
      if (!Number.isInteger(query.bucketSeconds) || query.bucketSeconds < 1 || query.bucketSeconds > 86_400) {
        throw new RangeError("bucketSeconds must be an integer from 1 to 86400");
      }
      const excludeSynthetic = query.excludeSynthetic === true;
      const values: SqlValue[] = [query.sensorId, query.metric, query.from, query.to, query.bucketSeconds, limit];
      const cached = await cachedBucketedHistory(this, { query, values });
      if (cached) return cached.map(measurementFromRow);
      const result = await this.__query<MeasurementRow>(rawBucketedHistorySql(this.schema, {
        excludeSynthetic,
        includeMetadata: query.includeMetadata !== false,
        measurements: await archiveMeasurementReadSource(this, query),
      }), values, query);
      return result.rows.map(measurementFromRow);
    },
  async __analyticsAggregateReadable(
    this: TimeseriesStoreInternals,
    base: MeasurementAnalyticsBaseBucket,
    control: QueryControl,
  ): Promise<boolean> {
      // Plain-PostgreSQL archives fall back to views without these aggregates.
      const name = measurementAnalyticsAggregateName(base);
      const readable = this[timeseriesStoreState].readableAggregates;
      if (readable.has(name)) return true;
      if (await this.__relationKind(name, control) === null) return false;
      readable.add(name);
      return true;
    },
  async measurementSampleGaps(this: TimeseriesStoreInternals, query: MeasurementGapQuery): Promise<MeasurementGapRecord[]> {
      const limit = positiveInteger(query.limit, 100, 1_000);
      if (!Number.isFinite(query.minimumGapMs) || query.minimumGapMs <= 0) {
        throw new RangeError("minimumGapMs must be a positive finite number");
      }
      const result = await this.__query<MeasurementGapRow>(`WITH ordered AS (
          SELECT observed_at, LAG(observed_at) OVER (ORDER BY observed_at) AS previous_observed_at
          FROM ${await archiveMeasurementReadSource(this, query)}
          WHERE sensor_id = $1 AND metric = $2 AND source = $3 AND quality = 'good'
            AND observed_at >= $4::TIMESTAMPTZ AND observed_at <= $5::TIMESTAMPTZ
        )
        SELECT previous_observed_at AS started_at, observed_at AS ended_at,
          EXTRACT(EPOCH FROM observed_at - previous_observed_at) * 1000.0 AS duration_ms
        FROM ordered
        WHERE previous_observed_at IS NOT NULL
          AND observed_at - previous_observed_at > $6::DOUBLE PRECISION * INTERVAL '1 millisecond'
        ORDER BY previous_observed_at ASC
        LIMIT $7`, [
        query.sensorId,
        query.metric,
        query.source,
        query.from,
        query.to,
        query.minimumGapMs,
        limit,
      ], query);
      return result.rows.map((row) => ({
        startedAt: timestamp(row.started_at),
        endedAt: timestamp(row.ended_at),
        durationMs: Math.max(0, Math.round(Number(row.duration_ms))),
      }));
    },
  async thermalMeasurementHistory(
    this: TimeseriesStoreInternals,
    query: ThermalMeasurementHistoryQuery,
  ): Promise<MeasurementSampleRecord[]> {
      const metrics = [...new Set(query.metrics)];
      if (metrics.length === 0) return [];
      const bucketMinutes = positiveInteger(query.bucketMinutes, 5, 60);
      const limitPerMetric = positiveInteger(query.limitPerMetric, 5_000, 20_000);
      const base = bucketMinutes === 60 ? "1h" : bucketMinutes % 5 === 0 ? "5m" : "1m";
      const values = [query.sensorId, metrics, query.from, query.to, bucketMinutes, limitPerMetric, query.excludeSynthetic ?? false];
      const result = query.dataMode === undefined ? await readCompatibilityAggregate(this, {
        query, base, minimumCacheRangeMs: 86_400_000,
        read: (source) => source === "legacy"
          ? this.__query<ThermalMeasurementRow>(thermalHistorySql(this.schema, { base, source }),
            [...values, MEASUREMENT_ANALYTICS_BUCKETS[base].interval], query)
          : this.__query<ThermalMeasurementRow>(thermalHistorySql(this.schema, {
            base, source: source === "canonical-cached" ? "cached" : "raw", scope: "canonical",
          }), values, query),
      }) : await readVerifiedThermalHistory(this, { query, base, values, dataMode: query.dataMode });
      if (result.rows.some((row) => !row.coverage_complete)) {
        throw new Error("Telemetry rollups are still materializing the requested thermal history");
      }
      return result.rows.flatMap((row) => row.observed_at === null ? [] : [measurementFromRow({
        sensor_id: row.sensor_id,
        metric: row.metric,
        value: row.value!,
        canonical_unit: row.canonical_unit!,
        observed_at: row.observed_at,
        source: row.source!,
        quality: row.quality!,
        metadata: row.metadata ?? {},
        ...(row.data_mode === undefined ? {} : { data_mode: row.data_mode }),
      })]);
    },
  async measurementWindow(this: TimeseriesStoreInternals, query: MeasurementWindowQuery): Promise<MeasurementSampleRecord[]> {
      if (query.sensorIds.length === 0 || query.metrics.length === 0) return [];
      const limit = positiveInteger(query.limit, 100_000, MAX_MEASUREMENT_WINDOW_LIMIT);
      const verified = query.dataMode !== undefined;
      const modeColumn = verified ? ", data_mode, recorded_at" : "";
      const modeFilter = verified ? "AND data_mode = $6" : "";
      const modeParameters = query.dataMode === undefined ? [] : [query.dataMode];
      const measurements = verified ? qualifiedName(this.schema, "measurement_samples") : await archiveMeasurementReadSource(this, query);
      const result = await this.__query<MeasurementRow>(`SELECT sensor_id, metric, value, canonical_unit,
          observed_at, source, quality, metadata${modeColumn}
        FROM (
          SELECT sensor_id, metric, value, canonical_unit, observed_at, source, quality, metadata${modeColumn}
          FROM ${measurements}
          WHERE sensor_id = ANY($1::TEXT[]) AND metric = ANY($2::TEXT[])
            AND observed_at >= $3::TIMESTAMPTZ AND observed_at <= $4::TIMESTAMPTZ
            ${modeFilter}
          ORDER BY observed_at DESC, sensor_id DESC, metric DESC, source DESC
          LIMIT $5
        ) recent
        ORDER BY observed_at ASC, sensor_id ASC, metric ASC, source ASC`, [
        [...query.sensorIds],
        [...query.metrics],
        query.from,
        query.to,
        limit,
        ...modeParameters,
      ], query);
      return result.rows.map(measurementFromRow);
    },
  async measurementCoverage(this: TimeseriesStoreInternals, query: MeasurementCoverageQuery): Promise<ArchiveMeasurementCoverageRecord[]> {
      if (query.sensorIds.length === 0 || query.metrics.length === 0) return [];
      // Energy summaries need the two boundaries, not an aggregate over every
      // retained sample. Separate ordered probes use the existing series/time
      // index and stop at the first qualifying row in each direction.
      const sourceFilter = query.excludeSynthetic ? "AND source NOT IN ('mock', 'replay')" : "";
      const { dataMode } = query;
      const modeFilter = dataMode === undefined ? "" : "AND sample.data_mode = $3::TEXT";
      const modeColumn = dataMode === undefined ? "" : ", $3::TEXT AS data_mode";
      const modeParameters = dataMode === undefined ? [] : [dataMode];
      const result = await this.__query<MeasurementCoverageRow>(`SELECT sensor_id, metric,
          first_sample.observed_at AS coverage_start, last_sample.observed_at AS coverage_end${modeColumn}
        FROM unnest($1::TEXT[]) AS sensors(sensor_id)
        CROSS JOIN unnest($2::TEXT[]) AS metrics(metric)
        CROSS JOIN LATERAL (
          SELECT observed_at FROM ${qualifiedName(this.schema, "measurement_samples")} sample
          WHERE sample.sensor_id = sensors.sensor_id AND sample.metric = metrics.metric
            ${sourceFilter} ${modeFilter}
          ORDER BY observed_at ASC LIMIT 1
        ) first_sample
        CROSS JOIN LATERAL (
          SELECT observed_at FROM ${qualifiedName(this.schema, "measurement_samples")} sample
          WHERE sample.sensor_id = sensors.sensor_id AND sample.metric = metrics.metric
            ${sourceFilter} ${modeFilter}
          ORDER BY observed_at DESC LIMIT 1
        ) last_sample
        ORDER BY sensor_id, metric`, [[...new Set(query.sensorIds)], [...new Set(query.metrics)], ...modeParameters], query);
      return result.rows.map((row) => ({
        sensorId: row.sensor_id,
        metric: row.metric,
        start: timestamp(row.coverage_start),
        end: timestamp(row.coverage_end),
        ...(row.data_mode === undefined ? {} : { dataMode: row.data_mode }),
      }));
    },
  async measurementBuckets(this: TimeseriesStoreInternals, query: MeasurementBucketQuery): Promise<MeasurementBucketRecord[]> {
      const limit = positiveInteger(query.limit, 20_000, MAX_HISTORY_LIMIT);
      const values = [query.sensorId, query.metric, query.from, query.to, limit];
      const result = await readCompatibilityAggregate(this, {
        query, base: query.bucket,
        read: (source) => this.__query<MeasurementBucketRow>(fixedMeasurementBucketsSql(this.schema, { bucket: query.bucket, source }),
          source === "legacy" ? values : [...values, MEASUREMENT_BUCKETS[query.bucket].interval], query),
      });
      return result.rows.map(measurementBucketFromRow);
    },
});
