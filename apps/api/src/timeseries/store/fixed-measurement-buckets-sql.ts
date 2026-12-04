import { aggregateProjection, measurementAggregateName, measurementAnalyticsAggregateName, qualifiedName } from "../schema.js";
import type { MeasurementBucket } from "../types.js";
import { measurementCompatibilityRelation } from "../../telemetry/measurement-compatibility.js";
import { certifiedDayWindowsSql, type CompatibilityAggregateSource } from "./measurement-aggregate-freshness.js";

export function fixedMeasurementBucketsSql(schema: string, { bucket, source }: {
  bucket: MeasurementBucket;
  source: CompatibilityAggregateSource;
}): string {
  const relation = source === "legacy" ? qualifiedName(schema, measurementAggregateName(bucket))
    : canonicalBucketSource(schema, bucket, source === "canonical-cached");
  return `SELECT sensor_id, metric, bucket_start, sample_count, average, minimum, maximum, canonical_unit
    FROM (
      SELECT sensor_id, metric, bucket_start, sample_count, average, minimum, maximum, canonical_unit
      FROM ${relation}
      WHERE sensor_id = $1 AND metric = $2 AND bucket_start >= $3::TIMESTAMPTZ AND bucket_start <= $4::TIMESTAMPTZ
      ORDER BY bucket_start DESC LIMIT $5
    ) recent ORDER BY bucket_start ASC`;
}

function fixedBucketStart(time: string): string {
  return `date_bin($6::INTERVAL, ${time}, TIMESTAMPTZ '2000-01-01 00:00:00+00')`;
}

// The final bucket includes its observations after the requested instant.
// Add the width in UTC so a day bucket always ends at the next UTC midnight.
const fixedUntil = `(((${fixedBucketStart("$4::TIMESTAMPTZ")}) AT TIME ZONE 'UTC') + $6::INTERVAL) AT TIME ZONE 'UTC'`;

function canonicalBucketSource(schema: string, bucket: MeasurementBucket, cached: boolean): string {
  const samples = measurementCompatibilityRelation(qualifiedName(schema, "measurement_samples"), "observed_at");
  if (cached) return certifiedBucketSource(schema, { bucket, samples });
  const scoped = `(SELECT * FROM ${samples}
      WHERE sensor_id = $1 AND metric = $2 AND observed_at >= $3::TIMESTAMPTZ
        AND observed_at < (${fixedUntil}))`;
  return `(${aggregateProjection(fixedBucketStart("observed_at"), scoped)})`;
}

function certifiedBucketSource(schema: string, { bucket, samples }: { bucket: MeasurementBucket; samples: string }): string {
  const windows = certifiedDayWindowsSql(schema, { scope: "canonical", from: "$3::TIMESTAMPTZ", until: `(${fixedUntil})` });
  const aggregate = qualifiedName(schema, measurementAnalyticsAggregateName(bucket, "canonical"));
  return `(WITH ${windows}, bucket_inputs AS (
    SELECT cached.*
    FROM fresh_days day CROSS JOIN LATERAL (
      SELECT sample.bucket_start, sample.sample_count, sample.sum_value, sample.minimum, sample.maximum, sample.canonical_unit
      FROM ${aggregate} sample
      WHERE sample.sensor_id = $1 AND sample.metric = $2
        AND sample.bucket_start >= day.start_at AND sample.bucket_start < day.end_at
        AND sample.bucket_start >= $3::TIMESTAMPTZ AND sample.bucket_start <= $4::TIMESTAMPTZ
      OFFSET 0
    ) cached
    UNION ALL
    SELECT uncached.*
    FROM raw_ranges boundary CROSS JOIN LATERAL (
      SELECT ${fixedBucketStart("sample.observed_at")}, 1::BIGINT, sample.value, sample.value, sample.value, sample.canonical_unit
      FROM ${samples} sample
      WHERE sample.sensor_id = $1 AND sample.metric = $2
        AND sample.observed_at >= boundary.raw_from AND sample.observed_at < boundary.raw_to
        AND sample.observed_at >= $3::TIMESTAMPTZ AND sample.observed_at < (${fixedUntil})
      OFFSET 0
    ) uncached
    WHERE boundary.raw_from < boundary.raw_to
  )
  SELECT $1::TEXT AS sensor_id, $2::TEXT AS metric, bucket_start,
    sum(sample_count)::BIGINT AS sample_count, sum(sum_value) / sum(sample_count)::DOUBLE PRECISION AS average,
    min(minimum) AS minimum, max(maximum) AS maximum, min(canonical_unit) AS canonical_unit
  FROM bucket_inputs GROUP BY bucket_start)`;
}
