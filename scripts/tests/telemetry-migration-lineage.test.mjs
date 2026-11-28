import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { parseMigrationArgs, runDryMigration } from "../migrate-telemetry-to-timescale.mjs";
import { prepareArchiveMeasurementIdentities, validateArchiveMeasurementIdentities } from "../migrate-telemetry-to-timescale/archive-measurement-identities.mjs";
import { SOURCE_TABLES } from "../migrate-telemetry-to-timescale/configuration.mjs";
import { provisionDestination } from "../migrate-telemetry-to-timescale/destination-schema.mjs";
import { inventoryTelemetrySource } from "../migrate-telemetry-to-timescale/source-state.mjs";
import { buildOrLoadManifest, mapRows, migrateTables, upsertBatch, verifyAllTables, verifyBatch } from "../migrate-telemetry-to-timescale/transfer.mjs";
import { createTelemetryFixture, temporaryDirectory } from "./data-safety-test-support.mjs";

const schema = "telemetry";

function lineageFixture(t) {
  let database;
  t.after(() => database?.close());
  const directory = temporaryDirectory(t);
  const source = join(directory, "source.sqlite");
  database = createTelemetryFixture(source);
  database.exec(`
    ALTER TABLE measurement_samples ADD COLUMN data_mode TEXT;
    ALTER TABLE measurement_samples ADD COLUMN recorded_at TEXT;
    ALTER TABLE readings ADD COLUMN data_mode TEXT;
    ALTER TABLE outdoor_temperature_samples ADD COLUMN data_mode TEXT;
    UPDATE measurement_samples SET data_mode = 'live', recorded_at = '2026-07-18T10:00:01.123456Z';
    UPDATE readings SET data_mode = 'live';
    UPDATE outdoor_temperature_samples SET data_mode = 'demo', source = 'mock';
    INSERT INTO measurement_samples (sensor_id, metric, value, canonical_unit, timestamp, source, quality, data_mode)
      VALUES ('sensor-1', 'temperature', 30, 'degC', '2026-07-18T10:00:00.000Z', 'replay', 'good', 'demo'),
        ('sensor-1', 'temperature', 40, 'degC', '2026-07-18T11:00:00.000Z', 'api', 'good', NULL);
  `);
  return { database, source, checkpoint: join(directory, "migration.json") };
}

test("bulk migration preflight rejects contradictory mode tags and ambiguous recording times", async (t) => {
  const { database, source } = lineageFixture(t);
  const inventory = inventoryTelemetrySource(database);
  assert.deepEqual(inventory.measurement_samples.lineage, {
    demoRows: 1, liveRows: 1, unclassifiedRows: 1, invalidModes: 0, recordedRows: 1, invalidRecordingTimes: 0,
  });
  database.exec("UPDATE measurement_samples SET data_mode = 'live' WHERE source = 'replay'");
  database.exec("UPDATE measurement_samples SET recorded_at = '2026-07-18T10:00:01' WHERE recorded_at IS NOT NULL");
  await assert.rejects(runDryMigration({ source }), /invalid data mode[\s\S]*invalid recording timestamp/u);
  assert.throws(() => mapRows("measurement_samples", database.prepare("SELECT * FROM measurement_samples WHERE source = 'replay'").all()),
    /invalid data mode/u);
});

test("resuming an older bulk import fills matching lineage and keeps unknown or conflicting rows isolated", async (t) => {
  const { database, checkpoint } = lineageFixture(t);
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec("CREATE SCHEMA telemetry");
  // Execute production schema SQL and bulk transfer against PostgreSQL. The
  // embedded fixture provides no Timescale extension or hypertable catalog.
  const client = {
    async query(text, values = []) {
      if (text.includes("FROM pg_extension")) return { rows: [{ timescale_version: "2.28.3" }], rowCount: 1 };
      if (text.includes("timescaledb_information.hypertables")) return { rows: [{ configured: true }], rowCount: 1 };
      if (/CREATE EXTENSION|create_hypertable\(|set_chunk_time_interval\(/u.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes("CREATE TABLE")) return pg.exec(text);
      return pg.query(text, values);
    },
  };
  await provisionDestination(client, { schema: "telemetry", maintenanceTimeoutMs: 30_000 });
  const tables = ["measurement_samples", "readings", "outdoor_temperature_samples"];
  const payloads = tables.map((table) => [table, mapRows(table, database.prepare(`SELECT * FROM ${table}`).all())]);
  for (const [table, payload] of payloads) {
    await upsertBatch(client, table, { schema, payload: payload.map((row) => ({ ...row, data_mode: null, recorded_at: null })) });
  }
  const inventory = inventoryTelemetrySource(database);
  const manifest = {
    state: "complete", verification: { status: "passed" }, inventory,
    progress: Object.fromEntries(Object.entries(SOURCE_TABLES).map(([table]) =>
      [table, { cursor: null, rowsProcessed: inventory[table].rows, batches: 1, complete: true }])),
  };
  const options = { schema: "telemetry", checkpoint, batchSize: 2 };
  await migrateTables(client, database, options, manifest, { requested: false });
  const resumed = JSON.parse(readFileSync(checkpoint, "utf8"));
  assert.equal(resumed.verification, undefined);
  assert.equal(resumed.progress.measurement_samples.rowsProcessed, 3);
  assert.equal(resumed.progress.measurement_samples.batches, 2);
  for (const [table, payload] of payloads) {
    assert.equal((await verifyBatch(client, table, { schema, payload })).matchingRows, payload.length);
  }
  await migrateTables(client, database, options, resumed, { requested: false });
  assert.equal(resumed.progress.measurement_samples.batches, 2);
  const live = payloads[0][1].find((row) => row.data_mode === "live");
  await upsertBatch(client, "measurement_samples", { schema, payload: [{ ...live, data_mode: null, recorded_at: null }] });
  const conflicting = { ...live, value: 59, recorded_at: "2026-07-18T10:00:02.123456Z" };
  await upsertBatch(client, "measurement_samples", { schema, payload: [conflicting] });
  assert.equal((await verifyBatch(client, "measurement_samples", { schema, payload: [conflicting] })).matchingRows, 0);
  assert.equal((await verifyBatch(client, "measurement_samples", { schema, payload: [live] })).matchingRows, 1);
  assert.deepEqual((await pg.query("SELECT value, data_mode FROM telemetry.measurement_samples ORDER BY value")).rows, [
    { value: 19.5, data_mode: "live" }, { value: 30, data_mode: "demo" }, { value: 40, data_mode: null },
  ]);
});

test("scoped bulk transfer preserves both measurement identities, including across resumed batches", async (t) => {
  const { database, source, checkpoint } = lineageFixture(t);
  database.exec(`INSERT INTO measurement_samples
    (sensor_id, metric, value, canonical_unit, timestamp, source, quality, data_mode)
    SELECT sensor_id, metric, 18, canonical_unit, '2026-07-18T13:00:00+03:00', source, quality, NULL
    FROM measurement_samples WHERE data_mode = 'live'`);
  assert.equal(inventoryTelemetrySource(database).measurement_samples.duplicateKeyRows, 1);
  const options = parseMigrationArgs(["--source", source, "--checkpoint", checkpoint, "--batch-size", "1",
    "--measurement-mode-identities"], { PGHOST: "example.test" });
  const manifest = await buildOrLoadManifest(options);
  assert.equal(manifest.inventory.measurement_samples.duplicateKeyRows, 0);
  await assert.rejects(buildOrLoadManifest({ ...options, measurementModeIdentities: false }), /different measurement identity/u);
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`CREATE SCHEMA telemetry;
    CREATE TABLE telemetry.measurement_samples (
      sensor_id text, metric text, observed_at timestamptz, source text,
      value double precision, canonical_unit text, quality text, metadata jsonb,
      data_mode text, recorded_at timestamptz, PRIMARY KEY (sensor_id, metric, observed_at, source)
    )`);
  await pg.query("BEGIN");
  await prepareArchiveMeasurementIdentities(pg, schema);
  await prepareArchiveMeasurementIdentities(pg, schema);
  await pg.query("COMMIT");
  await validateArchiveMeasurementIdentities(pg, schema);
  const inventory = Object.fromEntries(Object.keys(SOURCE_TABLES).map((table) => [table, { exists: false }]));
  inventory.measurement_samples = manifest.inventory.measurement_samples;
  manifest.inventory = inventory;
  await assert.rejects(migrateTables(pg, database, options, manifest, { requested: true }), /latest committed checkpoint/u);
  assert.equal(manifest.progress.measurement_samples.rowsProcessed, 1);
  await migrateTables(pg, database, options, manifest, { requested: false });
  const report = await verifyAllTables(pg, database, options, inventory);
  assert.equal(report.measurement_samples.matchedRows, 4);
  assert.deepEqual(report.measurement_samples.destinationKey, ["sensor_id", "metric", "observed_at", "source", "data_mode"]);
  assert.deepEqual((await pg.query(`SELECT value, data_mode FROM telemetry.measurement_samples
    WHERE source = 'api' AND observed_at = '2026-07-18T10:00:00Z' ORDER BY value`)).rows, [
    { value: 18, data_mode: null }, { value: 19.5, data_mode: "live" },
  ]);
  const live = mapRows("measurement_samples", database.prepare("SELECT * FROM measurement_samples WHERE data_mode = 'live'").all())[0];
  const conflictingRetry = { ...options, payload: [{ ...live, data_mode: null }] };
  await upsertBatch(pg, "measurement_samples", conflictingRetry);
  assert.equal((await verifyBatch(pg, "measurement_samples", conflictingRetry)).matchingRows, 0);
  await pg.query("ALTER TABLE telemetry.measurement_samples DROP CONSTRAINT measurement_samples_mode_identity");
  await assert.rejects(validateArchiveMeasurementIdentities(pg, schema), /incompatible mode-scoped/u);
});
