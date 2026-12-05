import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdaptiveClimateArtifacts } from "../src/analytics/adaptive-monitoring/climate-artifacts.js";
import { AdaptiveClimateLedger } from "../src/analytics/adaptive-monitoring/climate-ledger.js";
import { qualifyAdaptiveClimateModel } from "../src/analytics/adaptive-monitoring/climate-qualification.js";
import { recordAdaptiveEpisodeRevision } from "../src/analytics/adaptive-monitoring/episode-revisions.js";
import { adaptiveQualificationWindow } from "../src/analytics/adaptive-monitoring/evidence.js";
import { retireAdaptiveHistory } from "../src/analytics/adaptive-monitoring/history-retention.js";
import { adaptiveHomeSnapshot } from "../src/analytics/adaptive-monitoring/snapshot-reader.js";
import { AdaptiveStorageCapacityError, adaptiveHomeAtEpisodeLimit, adaptiveStreamAtArtifactLimit,
  ADAPTIVE_HOME_EPISODE_LIMIT, ADAPTIVE_STREAM_ARTIFACT_LIMIT } from "../src/analytics/adaptive-monitoring/storage-capacity.js";
import { HOUR_MS } from "../src/analytics/forecast/models.js";
import { ClimateDatabase } from "../src/db.js";

const scope = { houseId: "house-main", dataMode: "demo", sensorId: "storage-temperature", metric: "temperature", purpose: "climate" } as const;
const settings = { houseId: scope.houseId, actorUserId: "owner" };
const DAY = 24 * HOUR_MS;

describe("Adaptive Home storage caps", () => {
  let database: ClimateDatabase;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    database = new ClimateDatabase(":memory:");
    database.createSensor({ id: scope.sensorId, houseId: scope.houseId, floorId: database.getHouse(scope.houseId)!.floors[0]!.id,
      name: "Bedroom thermometer", model: "Synthetic", room: "Bedroom", x: 1, y: 1, z: 1, tags: [], enabled: true,
      temperatureEntityId: "sensor.storage_temperature" });
    database.changeAdaptiveMonitoringSettings({ ...settings, change: { action: "set-mode", baseRevision: 0, dataMode: "demo", mode: "shadow" } });
  });
  afterEach(() => {
    database.close();
    vi.useRealTimers();
  });

  function snapshot() {
    return adaptiveHomeSnapshot(database, scope, { actor: "owner", limit: 1, visible: (id) => id === scope.sensorId, worker: null });
  }

  it("counts distinct episodes across epochs, permits existing transitions, and resumes after retirement releases a slot", () => {
    const current = database.ensureAdaptiveEvidenceEpoch(scope)!;
    const db = database.db;
    const now = Date.now();
    const old = now - 400 * DAY;
    db.exec(`INSERT INTO adaptive_evidence_epochs (id,property_id,house_id,sensor_id,metric,purpose,data_mode,baseline_id,
        configuration_digest,effective_at,recorded_at)
      WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<${ADAPTIVE_HOME_EPISODE_LIMIT - 1})
      SELECT printf('22222222-2222-4222-8222-%012d',n), 'property-main', 'house-main', 'old-fixture',
        'temperature', 'climate', 'demo', 'fixture', 'fixture-' || n, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'
      FROM numbers`);
    db.prepare(`INSERT INTO adaptive_climate_episode_revisions (epoch_id,direction,revision,state,target_hour,recorded_at)
      SELECT id,'higher',1,CASE WHEN id LIKE '%000000000001' THEN 'resolved' ELSE 'candidate' END,?,?
      FROM adaptive_evidence_epochs WHERE sensor_id='old-fixture'`).run(old - HOUR_MS, old);
    const record = (direction: "higher" | "lower", state: "candidate" | "stale" | "resolved") =>
      database.transaction(() => recordAdaptiveEpisodeRevision(database, {
        epochId: current.id, purpose: current.purpose, direction, state, targetHour: now - HOUR_MS, recordedAt: now,
      }));
    expect(adaptiveHomeAtEpisodeLimit(database, scope)).toBe(false);
    record("higher", "candidate");
    record("higher", "stale");
    expect(adaptiveHomeAtEpisodeLimit(database, scope)).toBe(true);
    expect(adaptiveHomeAtEpisodeLimit(database, { ...scope, houseId: "another-home" })).toBe(false);
    expect(() => record("lower", "candidate")).toThrow(AdaptiveStorageCapacityError);
    expect(snapshot()).toMatchObject({
      state: "paused", counts: { paused: 1 }, warnings: [{ code: "adaptive-storage-limit" }],
      streams: { items: [{ state: "paused", reason: "storage-limit" }] },
    });
    record("higher", "resolved");
    expect(adaptiveHomeAtEpisodeLimit(database, scope)).toBe(true);
    retireAdaptiveHistory(database, now);
    expect(adaptiveHomeAtEpisodeLimit(database, scope)).toBe(false);
    expect(snapshot()).toMatchObject({ state: "collecting", warnings: [] });
    record("lower", "candidate");
    expect(adaptiveHomeAtEpisodeLimit(database, scope)).toBe(true);
    database.activateRealDataMode();
    expect(db.prepare("SELECT count(*) AS count FROM adaptive_retained_episodes").get()).toEqual({ count: 0 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("counts old artifact versions and rechecks capacity before an in-flight fit can publish", async () => {
    const past = database.ensureAdaptiveEvidenceEpoch(scope)!;
    database.changeAdaptiveMonitoringSettings({ ...settings, change: {
      action: "reset-baseline", baseRevision: 1, dataMode: "demo", reason: "Fixture baseline change",
    } });
    const current = database.ensureAdaptiveEvidenceEpoch(scope)!;
    const window = adaptiveQualificationWindow(Date.parse(current.effectiveAt));
    vi.setSystemTime(window.to + 5_000);
    const db = database.db;
    const old = Date.now() - 400 * DAY;
    const insert = db.prepare("INSERT INTO adaptive_climate_artifacts VALUES (?,?,?,?, 'fixture','{}')");
    for (let index = 0; index < ADAPTIVE_STREAM_ARTIFACT_LIMIT - 1; index++) {
      insert.run(past.id, `fixture/v${index % 2}`, old + index, old + index);
    }
    const run = vi.fn(async (input: Parameters<typeof qualifyAdaptiveClimateModel>[0]) => {
      insert.run(past.id, "fixture/v9", old + 200, old + 200);
      return qualifyAdaptiveClimateModel(input);
    });
    const artifacts = new AdaptiveClimateArtifacts(database, run);
    const signal = new AbortController().signal;
    expect(await artifacts.evaluate(current, signal)).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(adaptiveStreamAtArtifactLimit(database, scope)).toBe(true);
    expect(adaptiveStreamAtArtifactLimit(database, { ...scope, purpose: "sensor-comparison" })).toBe(false);
    expect(await artifacts.evaluate(current, signal)).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(snapshot()).toMatchObject({ state: "paused", warnings: [{ code: "adaptive-storage-limit" }] });
    expect(new AdaptiveClimateLedger(database, artifacts).advance(current)).toEqual({ predictions: 0, outcomes: 0 });
    retireAdaptiveHistory(database, Date.now());
    expect(adaptiveStreamAtArtifactLimit(database, scope)).toBe(false);
    const resumed = new AdaptiveClimateArtifacts(database, async (input) => qualifyAdaptiveClimateModel(input));
    expect(await resumed.evaluate(current, signal)).toBe(true);
    expect(snapshot()).toMatchObject({ warnings: [] });
  });
});
