import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isAdaptiveHomeSnapshot } from "@climate-twin/contracts";
import { quantile } from "@climate-twin/analytics-kernel";
import { createApi } from "../../apps/api/dist/app.js";
import { loadConfig } from "../../apps/api/dist/config.js";
import { BENCHMARK_HOME, BENCHMARK_STREAMS, seedAdaptiveBenchmark } from "./fixture.mjs";

const BATCH_SIZE = 8;
const REQUEST_TIMEOUT_MS = 8_000;
const PAUSE_BETWEEN_PASSES_MS = 750;
const TEMP_PREFIX = "stugu-adaptive-bench-";

async function jsonRequest(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Benchmark request failed: ${options.method ?? "GET"} ${url.pathname || url} (${response.status})`);
  return { response, body: await response.json() };
}

async function signIn(origin) {
  const { response } = await jsonRequest(new URL("/api/v1/auth/setup", origin), {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email: "adaptive-benchmark@example.test", password: randomBytes(24).toString("base64url") }),
  });
  const session = response.headers.getSetCookie().find((cookie) => cookie.startsWith("stuga_session="));
  assert.ok(session, "Fixture must use a signed-in account");
  return session.split(";", 1)[0];
}

async function startServer(runtime) {
  const server = runtime.app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

function batchSamples({ sensorIds, batch, ingestFrom }) {
  const timestamp = new Date(ingestFrom + batch).toISOString();
  return Array.from({ length: BATCH_SIZE }, (_, index) => ({
    sensorId: sensorIds[(batch * BATCH_SIZE + index) % sensorIds.length],
    metric: "temperature", value: 19 + (batch % 24) * 0.1, canonicalUnit: "°C", timestamp, source: "api", quality: "good",
  }));
}

async function measureIngestion({ origin, ingestKey, sensorIds, ingestFrom, until, isWorkerActive }) {
  const batches = [];
  let overlapSamples = 0;
  const started = performance.now();
  while (performance.now() < until()) {
    const overlap = isWorkerActive();
    const samples = batchSamples({ sensorIds, batch: batches.length, ingestFrom });
    const { body } = await jsonRequest(new URL("/api/v2/measurements", origin), {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": ingestKey },
      body: JSON.stringify({ samples }),
    });
    assert.equal(body.accepted, samples.length, "Every fixture measurement must be ingested once");
    batches.push(body.accepted);
    if (overlap) overlapSamples += body.accepted;
  }
  const elapsedMs = performance.now() - started;
  const samples = batches.reduce((total, count) => total + count, 0);
  return { samples, batches: batches.length, elapsedMs, samplesPerSecond: 1_000 * samples / elapsedMs, overlapSamples };
}

async function measureReads({ url, cookie, validate, until, isWorkerActive }) {
  const durations = [];
  const concurrent = [];
  while (performance.now() < until()) {
    const overlap = isWorkerActive();
    const start = performance.now();
    const { body } = await jsonRequest(url, { headers: { cookie } });
    validate(body);
    const elapsed = performance.now() - start;
    durations.push(elapsed);
    if (overlap) concurrent.push(elapsed);
  }
  return {
    requests: durations.length, medianMs: quantile(durations, 0.5), p95Ms: quantile(durations, 0.95),
    overlappingRequests: concurrent.length, overlappingP95Ms: quantile(concurrent, 0.95),
  };
}

async function driveWorker(worker, until) {
  const passes = [];
  do {
    const start = performance.now();
    await worker.runOnce();
    passes.push({ elapsedMs: performance.now() - start, ...worker.status() });
    if (performance.now() + PAUSE_BETWEEN_PASSES_MS >= until()) break;
    await delay(PAUSE_BETWEEN_PASSES_MS);
  } while (performance.now() < until());
  return passes;
}

async function observeCancellation(worker) {
  const pending = worker.runOnce();
  const end = performance.now() + 2_000;
  try {
    while (worker.status().state !== "running" && performance.now() < end) await delay(1);
    const observedRunning = worker.status().state === "running";
    const start = performance.now();
    await worker.stop();
    return { observedRunning, elapsedMs: performance.now() - start, finalState: worker.status().state };
  } finally {
    await pending;
  }
}

function modelCounts(database) {
  const climate = database.db.prepare(`SELECT count(*) AS count FROM adaptive_climate_artifacts
    WHERE json_extract(report_json, '$.state') = 'technical-pass'`).get().count;
  const reference = database.db.prepare(`SELECT count(*) AS count FROM adaptive_reference_artifacts
    WHERE json_type(result_json, '$.calibration') = 'object'`).get().count;
  return { climate, reference };
}

async function runConcurrentLoad({ runtime, mode, origin, cookie, sensorIds, ingestKey, ingestFrom, seconds }) {
  const adaptive = new URL(`/api/v2/monitoring/houses/${BENCHMARK_HOME}/adaptive?dataMode=live`, origin);
  const foreground = new URL(`/api/v2/measurements/snapshot?houseId=${BENCHMARK_HOME}`, origin);
  const common = { cookie };
  const checkAdaptive = (body) => {
    assert.ok(isAdaptiveHomeSnapshot(body), "Expected the canonical Adaptive Home snapshot");
    assert.equal(body.settings.mode, mode);
    assert.equal(body.counts.total, BENCHMARK_STREAMS + 1);
  };
  const checkForeground = (body) => {
    assert.ok(Array.isArray(body.snapshot), "Expected a foreground measurement snapshot");
    assert.equal(body.snapshot.length, BENCHMARK_STREAMS);
  };
  checkAdaptive((await jsonRequest(adaptive, { headers: common })).body);
  checkForeground((await jsonRequest(foreground, { headers: common })).body);
  const worker = runtime.adaptiveCollection;
  const isWorkerActive = () => worker.status().state === "running";
  let deadline = performance.now() + seconds * 1_000;
  const control = { until: () => deadline, isWorkerActive };
  const stopOnFailure = async (promise) => {
    try {
      return await promise;
    } catch (error) {
      deadline = 0;
      await worker.stop();
      throw error;
    }
  };
  const rssBefore = process.memoryUsage.rss();
  const load = [driveWorker(worker, control.until), measureIngestion({ origin, ingestKey, sensorIds, ingestFrom, ...control }),
    measureReads({ url: foreground, validate: checkForeground, ...common, ...control }),
    measureReads({ url: adaptive, validate: checkAdaptive, ...common, ...control })];
  const outcomes = await Promise.allSettled(load.map(stopOnFailure));
  const failure = outcomes.find((outcome) => outcome.status === "rejected");
  if (failure) throw failure.reason;
  const [workerPasses, ingestion, foregroundReads, adaptiveReads] = outcomes.map(({ value }) => value);
  const peakRss = process.resourceUsage().maxRSS * 1024;
  const qualifiedModels = modelCounts(runtime.database);
  const cancellation = mode === "shadow" ? await observeCancellation(worker) : null;
  return { workerPasses, ingestion, foregroundReads, adaptiveReads, rssBefore, peakRss, qualifiedModels, cancellation };
}

async function removeFixture(root, directory) {
  const target = await realpath(directory);
  if (dirname(target) !== root || !basename(target).startsWith(TEMP_PREFIX)) throw new Error("Unexpected benchmark temporary directory");
  await rm(target, { recursive: true, force: true });
}

export async function runAdaptiveBenchmarkPhase(options) {
  const { mode, seconds, anchor } = options;
  assert.ok(mode === "off" || mode === "shadow");
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, TEMP_PREFIX));
  let runtime;
  let server;
  try {
    const ingestKey = randomBytes(24).toString("base64url");
    runtime = createApi({
      config: loadConfig({
        NODE_ENV: "test", DATABASE_PATH: join(directory, "fixture.sqlite"), ASSET_DIRECTORY: join(directory, "assets"),
        LOCAL_AUTH_TEST_BYPASS: "false", MOCK_ENABLED: "false", TIMESERIES_ENABLED: "false", INGEST_API_KEY: ingestKey,
      }),
      startBackground: false,
    });
    const fixture = seedAdaptiveBenchmark(runtime.database, { mode, anchor });
    const endpoint = await startServer(runtime);
    server = endpoint.server;
    const cookie = await signIn(endpoint.origin);
    const metrics = await runConcurrentLoad({ runtime, mode, origin: endpoint.origin, cookie, ...fixture, ingestKey, seconds });
    return { mode, seededHours: fixture.seededHours, ...metrics };
  } finally {
    server?.closeAllConnections();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    try {
      await runtime?.close();
    } finally {
      await removeFixture(root, directory);
    }
  }
}
