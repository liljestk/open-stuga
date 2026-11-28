/** Select one visible row per pre-migration measurement key before applying read filters. */
export function measurementCompatibilityRelation(relation: string, time: "timestamp" | "observed_at"): string {
  return `(SELECT sample.* FROM ${relation} sample
    WHERE sample.data_mode IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM ${relation} verified
      WHERE verified.sensor_id = sample.sensor_id AND verified.metric = sample.metric
        AND verified.${time} = sample.${time} AND verified.source = sample.source
        AND verified.data_mode IS NOT NULL
    ))`;
}
