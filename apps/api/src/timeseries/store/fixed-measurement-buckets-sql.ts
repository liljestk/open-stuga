import { aggregateProjection, measurementAggregateName, qualifiedName } from "../schema.js";
import type { MeasurementBucket } from "../types.js";
import { measurementCompatibilityRelation } from "../../telemetry/measurement-compatibility.js";

export function fixedMeasurementBucketsSql(schema: string, { bucket, modeScoped }: {
  bucket: MeasurementBucket;
  modeScoped: boolean;
}): string {
  const source = modeScoped ? canonicalBucketSource(schema) : qualifiedName(schema, measurementAggregateName(bucket));
  return `SELECT sensor_id, metric, bucket_start, sample_count, average, minimum, maximum, canonical_unit
    FROM (
      SELECT sensor_id, metric, bucket_start, sample_count, average, minimum, maximum, canonical_unit
      FROM ${source}
      WHERE sensor_id = $1 AND metric = $2 AND bucket_start >= $3::TIMESTAMPTZ AND bucket_start <= $4::TIMESTAMPTZ
      ORDER BY bucket_start DESC LIMIT $5
    ) recent ORDER BY bucket_start ASC`;
}

function canonicalBucketSource(schema: string): string {
  const samples = measurementCompatibilityRelation(qualifiedName(schema, "measurement_samples"), "observed_at");
  const origin = "TIMESTAMPTZ '2000-01-01 00:00:00+00'";
  const bucketStart = (time: string) => `date_bin($6::INTERVAL, ${time}, ${origin})`;
  // Legacy queries select buckets by start, so the final bucket includes rows after the requested instant.
  const scoped = `(SELECT * FROM ${samples}
      WHERE sensor_id = $1 AND metric = $2 AND observed_at >= $3::TIMESTAMPTZ
        AND observed_at < ${bucketStart("$4::TIMESTAMPTZ")} + $6::INTERVAL)`;
  return `(${aggregateProjection(bucketStart("observed_at"), scoped)})`;
}
