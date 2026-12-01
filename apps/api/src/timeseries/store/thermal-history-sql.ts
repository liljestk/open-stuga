import { measurementCompatibilityRelation } from "../../telemetry/measurement-compatibility.js";
import { measurementAnalyticsAggregateName, qualifiedName, type MeasurementAnalyticsBaseBucket } from "../schema.js";
import { certifiedDayWindowsSql, type MaterializedMeasurementScope } from "./measurement-aggregate-freshness.js";

const thermalSampleFilter = `sample.quality IN ('good', 'estimated') AND sample.source <> 'replay'
      AND (NOT $7::BOOLEAN OR sample.source <> 'mock')`;

type ThermalHistorySource =
  | { source: "legacy"; scope?: never }
  | { source: "raw" | "cached"; scope: MaterializedMeasurementScope };

export function thermalHistorySql(schema: string, { base, source, scope }: {
  base: MeasurementAnalyticsBaseBucket;
} & ThermalHistorySource): string {
  const table = qualifiedName(schema, "measurement_samples");
  const measurements = scope === "canonical" ? measurementCompatibilityRelation(table, "observed_at") : table;
  const aggregate = qualifiedName(schema, measurementAnalyticsAggregateName(base, scope ?? "compatibility"));
  const filter = scope === "verified" ? `${thermalSampleFilter} AND sample.data_mode = $8::TEXT` : thermalSampleFilter;
  const sources = source === "raw" ? rawThermalSources(measurements, filter)
    : source === "cached" ? certifiedThermalSources(schema, { measurements, aggregate, scope, filter })
    : cachedThermalSources({ measurements, aggregate });
  return `WITH requested_metrics AS (
    SELECT unnest($2::TEXT[]) AS metric
  ), ${sources}, aggregated AS (
    SELECT metric,
      date_bin(make_interval(mins => $5::INT), observed_at, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS observed_at,
      (SUM(sum_value * CASE quality WHEN 'estimated' THEN 0.25 ELSE 1.0 END)
        / NULLIF(SUM(sample_count * CASE quality WHEN 'estimated' THEN 0.25 ELSE 1.0 END), 0))::DOUBLE PRECISION AS value,
      MIN(canonical_unit) AS canonical_unit,
      MIN(source) AS source,
      CASE WHEN BOOL_OR(quality = 'good') THEN 'good' ELSE 'estimated' END AS quality,
      '{}'::JSONB AS metadata
    FROM source_rows
    GROUP BY metric, date_bin(make_interval(mins => $5::INT), observed_at, TIMESTAMPTZ '1970-01-01 00:00:00+00')
  ), ranked AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY metric ORDER BY observed_at DESC) AS bucket_rank
    FROM aggregated
  )
  SELECT $1::TEXT AS sensor_id, requested.metric, ranked.value, ranked.canonical_unit,
    ranked.observed_at, ranked.source, ranked.quality, ranked.metadata,
    coverage.complete AS coverage_complete${scope === "verified" ? ", $8::TEXT AS data_mode" : ""}
  FROM requested_metrics requested
  JOIN coverage USING (metric)
  LEFT JOIN ranked ON ranked.metric = requested.metric AND ranked.bucket_rank <= $6
  ORDER BY ranked.observed_at ASC NULLS FIRST, requested.metric ASC`;
}

const completeCoverage = `coverage AS (
    SELECT metric, TRUE AS complete FROM requested_metrics
  )`;

function rawThermalSources(measurements: string, filter: string): string {
  return `${completeCoverage}, source_rows AS (
    SELECT sample.metric, sample.observed_at, sample.value AS sum_value, 1::BIGINT AS sample_count,
      sample.canonical_unit, sample.source, sample.quality
    FROM ${measurements} sample
    WHERE sample.sensor_id = $1 AND sample.metric = ANY($2::TEXT[])
      AND sample.observed_at >= $3::TIMESTAMPTZ AND sample.observed_at <= $4::TIMESTAMPTZ
      AND ${filter}
  )`;
}

function certifiedThermalSources(schema: string, { measurements, aggregate, scope, filter }: {
  measurements: string;
  aggregate: string;
  scope: MaterializedMeasurementScope;
  filter: string;
}): string {
  const windows = certifiedDayWindowsSql(schema, {
    scope, from: "$3::TIMESTAMPTZ", until: "($4::TIMESTAMPTZ + INTERVAL '1 microsecond')",
  });
  return `${windows}, ${completeCoverage}, source_rows AS (
    SELECT cached.*
    FROM fresh_days day CROSS JOIN requested_metrics requested
    CROSS JOIN LATERAL (
      SELECT sample.metric, sample.bucket_start AS observed_at,
        sample.sum_value, sample.sample_count, sample.canonical_unit, sample.source, sample.quality
      FROM ${aggregate} sample
      WHERE sample.sensor_id = $1 AND sample.metric = requested.metric
        AND sample.bucket_start >= day.start_at AND sample.bucket_start < day.end_at
        AND sample.bucket_start >= $3::TIMESTAMPTZ AND sample.bucket_start <= $4::TIMESTAMPTZ
        AND ${filter}
      OFFSET 0
    ) cached
    UNION ALL
    SELECT uncached.*
    FROM raw_ranges boundary CROSS JOIN requested_metrics requested
    CROSS JOIN LATERAL (
      SELECT sample.metric, sample.observed_at, sample.value, 1::BIGINT,
        sample.canonical_unit, sample.source, sample.quality
      FROM ${measurements} sample
      WHERE sample.sensor_id = $1 AND sample.metric = requested.metric
        AND sample.observed_at >= boundary.raw_from AND sample.observed_at < boundary.raw_to
        AND sample.observed_at >= $3::TIMESTAMPTZ AND sample.observed_at <= $4::TIMESTAMPTZ
        AND ${filter}
      OFFSET 0
    ) uncached
    WHERE boundary.raw_from < boundary.raw_to
  )`;
}

function cachedThermalSources({ measurements, aggregate }: { measurements: string; aggregate: string }): string {
  return `bounds AS (
    SELECT date_bin($8::INTERVAL, $3::TIMESTAMPTZ, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS from_bucket,
      date_bin($8::INTERVAL, $4::TIMESTAMPTZ, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS to_bucket
  ), limits AS (
    SELECT CASE WHEN from_bucket = $3::TIMESTAMPTZ THEN from_bucket
        ELSE from_bucket + $8::INTERVAL END AS full_from,
      to_bucket AS full_to FROM bounds
  ), raw_bounds AS (
    SELECT requested.metric, first_sample.observed_at AS first_at, last_sample.observed_at AS last_at
    FROM requested_metrics requested CROSS JOIN limits
    LEFT JOIN LATERAL (
      SELECT sample.observed_at FROM ${measurements} sample
      WHERE sample.sensor_id = $1 AND sample.metric = requested.metric
        AND sample.observed_at >= limits.full_from AND sample.observed_at < limits.full_to
        AND ${thermalSampleFilter}
      ORDER BY sample.observed_at ASC LIMIT 1
    ) first_sample ON TRUE
    LEFT JOIN LATERAL (
      SELECT sample.observed_at FROM ${measurements} sample
      WHERE sample.sensor_id = $1 AND sample.metric = requested.metric
        AND sample.observed_at >= limits.full_from AND sample.observed_at < limits.full_to
        AND ${thermalSampleFilter}
      ORDER BY sample.observed_at DESC LIMIT 1
    ) last_sample ON TRUE
  ), aggregate_bounds AS (
    SELECT requested.metric, first_bucket.bucket_start AS first_bucket,
      last_bucket.bucket_start AS last_bucket
    FROM requested_metrics requested CROSS JOIN limits
    LEFT JOIN LATERAL (
      SELECT sample.bucket_start FROM ${aggregate} sample
      WHERE sample.sensor_id = $1 AND sample.metric = requested.metric
        AND sample.bucket_start >= limits.full_from AND sample.bucket_start < limits.full_to
        AND ${thermalSampleFilter}
      ORDER BY sample.bucket_start ASC LIMIT 1
    ) first_bucket ON TRUE
    LEFT JOIN LATERAL (
      SELECT sample.bucket_start FROM ${aggregate} sample
      WHERE sample.sensor_id = $1 AND sample.metric = requested.metric
        AND sample.bucket_start >= limits.full_from AND sample.bucket_start < limits.full_to
        AND ${thermalSampleFilter}
      ORDER BY sample.bucket_start DESC LIMIT 1
    ) last_bucket ON TRUE
  ), coverage AS (
    SELECT raw.metric, raw.first_at IS NULL OR (
      aggregate.first_bucket <= date_bin($8::INTERVAL, raw.first_at, TIMESTAMPTZ '1970-01-01 00:00:00+00')
      AND aggregate.last_bucket >= date_bin($8::INTERVAL, raw.last_at, TIMESTAMPTZ '1970-01-01 00:00:00+00')
    ) AS complete
    FROM raw_bounds raw JOIN aggregate_bounds aggregate USING (metric)
  ), source_rows AS (
    SELECT sample.metric, sample.bucket_start AS observed_at,
      sample.sum_value, sample.sample_count, sample.canonical_unit, sample.source, sample.quality
    FROM ${aggregate} sample CROSS JOIN limits
    WHERE sample.sensor_id = $1 AND sample.metric = ANY($2::TEXT[])
      AND sample.bucket_start >= limits.full_from AND sample.bucket_start < limits.full_to
      AND ${thermalSampleFilter}
    UNION ALL
    SELECT sample.metric,
      date_bin($8::INTERVAL, sample.observed_at, TIMESTAMPTZ '1970-01-01 00:00:00+00'),
      sample.value, 1::BIGINT, sample.canonical_unit, sample.source, sample.quality
    FROM ${measurements} sample CROSS JOIN limits
    WHERE sample.sensor_id = $1 AND sample.metric = ANY($2::TEXT[])
      AND sample.observed_at >= $3::TIMESTAMPTZ AND sample.observed_at <= $4::TIMESTAMPTZ
      AND (sample.observed_at < limits.full_from OR sample.observed_at >= limits.full_to)
      AND ${thermalSampleFilter}
  )`;
}
