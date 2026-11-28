import type { QueryControl } from "../types.js";
import { timeseriesStoreState, type TimeseriesStoreInternals } from "./core.js";

interface MeasurementIdentityQuery {
  columns: readonly string[];
  control: QueryControl;
}

/** Detect the maintenance-installed measurement key without scanning any telemetry rows. */
export async function hasModeScopedMeasurementIdentity(
  store: TimeseriesStoreInternals,
  { columns, control }: MeasurementIdentityQuery,
): Promise<boolean> {
  const state = store[timeseriesStoreState];
  if (state.modeScopedMeasurementIdentity !== undefined) return state.modeScopedMeasurementIdentity;
  const result = await store.__query<{ scoped: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_index definition
    JOIN pg_class relation ON relation.oid = definition.indrelid
    JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = $1 AND relation.relname = 'measurement_samples'
      AND definition.indisunique AND definition.indisvalid AND definition.indisready AND definition.indimmediate
      AND definition.indpred IS NULL AND definition.indexprs IS NULL
      AND (to_jsonb(definition)->>'indnullsnotdistinct')::boolean IS TRUE
      AND ARRAY(SELECT attribute.attname::text
        FROM unnest(definition.indkey) WITH ORDINALITY key(attnum, position)
        JOIN pg_attribute attribute ON attribute.attrelid = relation.oid AND attribute.attnum = key.attnum
        WHERE key.position <= definition.indnkeyatts ORDER BY key.position) = $2::text[]
  ) AS scoped`, [store.schema, [...columns]], control);
  const scoped = result.rows[0]?.scoped === true;
  state.modeScopedMeasurementIdentity = scoped;
  return scoped;
}
