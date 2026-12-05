import { destinationKey, q } from "./configuration.mjs";

const table = "measurement_samples";
const identityName = "measurement_samples_mode_identity";
const scopedKey = destinationKey(table, { measurementModeIdentities: true });
const legacyKey = destinationKey(table);

async function measurementIdentityIndexes(client, schema) {
  const { rows } = await client.query(`SELECT constraint_definition.conname AS name,
    definition.indisprimary AS primary_key, definition.indnullsnotdistinct AS nulls_not_distinct,
    definition.indisvalid AND definition.indisready AND definition.indimmediate AS valid,
    definition.indpred IS NULL AND definition.indexprs IS NULL AS unfiltered,
    ARRAY(SELECT attribute.attname::text
      FROM unnest(definition.indkey) WITH ORDINALITY key(attnum, position)
      LEFT JOIN pg_attribute attribute ON attribute.attrelid = relation.oid AND attribute.attnum = key.attnum
      WHERE key.position <= definition.indnkeyatts ORDER BY key.position) AS columns
    FROM pg_index definition
    JOIN pg_class relation ON relation.oid = definition.indrelid
    JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
    LEFT JOIN pg_constraint constraint_definition ON constraint_definition.conindid = definition.indexrelid
      AND constraint_definition.conrelid = relation.oid AND constraint_definition.contype IN ('p', 'u')
    WHERE namespace.nspname = $1 AND relation.relname = $2 AND definition.indisunique`, [schema, table]);
  return rows;
}

function matchesKey(index, columns) {
  return index?.valid === true && index.unfiltered === true && index.columns.join("\0") === columns.join("\0");
}

function isScoped(indexes) {
  const [index] = indexes;
  return indexes.length === 1 && matchesKey(index, scopedKey)
    && index.name === identityName && index.primary_key === false && index.nulls_not_distinct === true;
}

export async function validateArchiveMeasurementIdentities(client, schema) {
  if (!isScoped(await measurementIdentityIndexes(client, schema))) {
    throw new Error(`Destination ${schema}.${table} has incompatible mode-scoped measurement identities`);
  }
}

/** Called inside the maintenance transaction, after creating or validating the hypertable. */
export async function prepareArchiveMeasurementIdentities(client, schema) {
  const relation = `${q(schema)}.${q(table)}`;
  await client.query(`LOCK TABLE ${relation} IN ACCESS EXCLUSIVE MODE`);
  const indexes = await measurementIdentityIndexes(client, schema);
  if (isScoped(indexes)) return;
  const [legacy] = indexes;
  if (indexes.length !== 1 || !matchesKey(legacy, legacyKey) || legacy.primary_key !== true || !legacy.name) {
    throw new Error(`Destination ${schema}.${table} has incompatible measurement identities`);
  }
  await client.query(`ALTER TABLE ${relation}
    ADD CONSTRAINT ${q(identityName)} UNIQUE NULLS NOT DISTINCT (${scopedKey.map(q).join(", ")})`);
  await client.query(`ALTER TABLE ${relation} DROP CONSTRAINT ${q(legacy.name)}`);
  await validateArchiveMeasurementIdentities(client, schema);
}
