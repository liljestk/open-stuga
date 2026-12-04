import { validateArchiveMeasurementIdentities } from "./archive-measurement-identities.mjs";
import { requireTimescaleDestination } from "./destination-schema.mjs";
import { acquireTelemetryMigrationLock, loadPgClient } from "./source-state.mjs";

const DAY_MS = 86_400_000;

async function prepareDays(store, { from, to, ...control }) {
  const end = Date.parse(to);
  for (let day = Date.parse(from); day < end; day += DAY_MS) {
    control.signal.throwIfAborted();
    const window = { ...control, from: new Date(day).toISOString(), to: new Date(day + DAY_MS).toISOString() };
    if (await store.countCertifiedCanonicalMeasurementDays(window) === 1) continue;
    if (await store.refreshMeasurementAggregates({ ...window, scope: "canonical" }) === 0) {
      throw new Error(`Canonical measurement aggregates could not be refreshed for ${window.from.slice(0, 10)}`);
    }
  }
}

export async function runCanonicalAggregateMaintenance(options) {
  const { TimeseriesStore } = await import("../../apps/api/dist/timeseries/store.js");
  const { archiveGenerationSchemaSql } = await import("../../apps/api/dist/timeseries/schema.js");
  const controller = new AbortController();
  const stop = () => controller.abort();
  const { connectionString, ...poolConfig } = options.pgClientConfig;
  const store = new TimeseriesStore({ schema: options.schema, connectionString, poolConfig });
  const window = { ...options.canonicalAggregateDays, signal: controller.signal, timeoutMs: options.maintenanceTimeoutMs };
  let client;
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    client = await loadPgClient({ ...options.pgClientConfig, statement_timeout: window.timeoutMs,
      connectionTimeoutMillis: window.timeoutMs });
    await acquireTelemetryMigrationLock(client, options.schema);
    await requireTimescaleDestination(client, options.schema);
    await validateArchiveMeasurementIdentities(client, options.schema);
    if (!options.verifyOnly) {
      for (const sql of archiveGenerationSchemaSql(options.schema)) {
        controller.signal.throwIfAborted();
        await client.query(sql);
      }
      await prepareDays(store, window);
    }
    const requestedDays = (Date.parse(window.to) - Date.parse(window.from)) / DAY_MS;
    const certifiedDays = await store.countCertifiedCanonicalMeasurementDays(window);
    if (certifiedDays !== requestedDays) {
      throw new Error(`Canonical measurement aggregates cover ${certifiedDays} of ${requestedDays} requested UTC days`);
    }
    console.log(`Canonical measurement aggregates verified for ${certifiedDays} UTC days from ${window.from.slice(0, 10)} to ${window.to.slice(0, 10)} (exclusive).`);
    return { from: window.from, to: window.to, certifiedDays };
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    try {
      await store.close();
    } finally {
      // Closing the session releases the migration lock.
      await client?.end();
    }
  }
}
