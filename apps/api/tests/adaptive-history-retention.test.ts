import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdaptiveEvidenceEpoch, AdaptiveFindingState } from "@climate-twin/contracts";
import { recordAdaptiveEpisodeRevision } from "../src/analytics/adaptive-monitoring/episode-revisions.js";
import { hasDueAdaptiveRetirement, retireAdaptiveHistory } from "../src/analytics/adaptive-monitoring/history-retention.js";
import { HOUR_MS, hourStart } from "../src/analytics/forecast/models.js";
import { ClimateDatabase } from "../src/db.js";

const houseId = "house-main";
const day = 24 * HOUR_MS;
const now = hourStart(Date.now());
const old = now - 400 * day;

describe("Adaptive Home annual retention", () => {
  let database: ClimateDatabase;
  let climate: AdaptiveEvidenceEpoch;
  let reference: AdaptiveEvidenceEpoch;

  beforeEach(() => {
    database = new ClimateDatabase(":memory:");
    for (const id of ["target", "peer"]) {
      database.createSensor({ id, houseId, floorId: database.getHouse(houseId)!.floors[0]!.id,
        name: id, model: "Synthetic", room: "", x: 1, y: 1, z: 1, tags: [], enabled: true, temperatureEntityId: `sensor.${id}` });
    }
    const settings = { houseId, actorUserId: "owner" };
    database.changeAdaptiveMonitoringSettings({ ...settings,
      change: { action: "set-mode", baseRevision: 0, dataMode: "demo", mode: "shadow" } });
    database.changeAdaptiveMonitoringSettings({ ...settings,
      change: { action: "set-reference-groups", baseRevision: 1, dataMode: "demo",
        referenceGroups: [{ targetSensorId: "target", kind: "reference-thermometer", referenceSensorIds: ["peer"], placement: "Same shelf" }] } });
    const scope = { houseId, dataMode: "demo", sensorId: "target", metric: "temperature" } as const;
    climate = database.ensureAdaptiveEvidenceEpoch({ ...scope, purpose: "climate" })!;
    reference = database.ensureAdaptiveEvidenceEpoch({ ...scope, purpose: "sensor-comparison" })!;
  });

  afterEach(() => database.close());

  function record(epoch: AdaptiveEvidenceEpoch, { state, direction, recordedAt }: {
    state: AdaptiveFindingState; direction: "higher" | "lower"; recordedAt: number;
  }) {
    recordAdaptiveEpisodeRevision(database, { epochId: epoch.id, purpose: epoch.purpose,
      state, direction, targetHour: hourStart(recordedAt - HOUR_MS), recordedAt });
  }

  function archiveBothPasses() {
    retireAdaptiveHistory(database, now);
    retireAdaptiveHistory(database, now);
  }

  it("resumes a bounded retirement scan, protects active or recent evidence, and never reuses a revision", () => {
    record(climate, { state: "stale", direction: "lower", recordedAt: old });
    for (let index = 0; index < 35; index++) {
      record(climate, { state: index === 34 ? "resolved" : "candidate", direction: "higher", recordedAt: old + index });
    }
    record(reference, { state: "candidate", direction: "lower", recordedAt: old });
    record(reference, { state: "resolved", direction: "lower", recordedAt: old + 1 });
    record(reference, { state: "candidate", direction: "higher", recordedAt: now - 364 * day });
    record(reference, { state: "resolved", direction: "higher", recordedAt: now - 363 * day });
    const revisions = (kind: "climate" | "reference") => database.db.prepare(`SELECT direction, revision, state
      FROM adaptive_${kind}_episode_revisions ORDER BY direction, revision`).all();
    expect(hasDueAdaptiveRetirement(database, now)).toBe(true);
    retireAdaptiveHistory(database, now);
    expect(revisions("climate")).toHaveLength(5);
    retireAdaptiveHistory(database, now + HOUR_MS);
    expect(revisions("climate")).toEqual([{ direction: "lower", revision: 1, state: "stale" }]);
    expect(revisions("reference")).toHaveLength(2);
    record(climate, { state: "candidate", direction: "higher", recordedAt: now });
    record(reference, { state: "candidate", direction: "lower", recordedAt: now });
    expect(revisions("climate")).toContainEqual({ direction: "higher", revision: 36, state: "candidate" });
    expect(revisions("reference")).toContainEqual({ direction: "lower", revision: 3, state: "candidate" });
    expect(hasDueAdaptiveRetirement(database, now)).toBe(false);
  });

  it("keeps a terminal row until earlier revisions expire if the clock went backward", () => {
    record(climate, { state: "candidate", direction: "higher", recordedAt: now - day });
    record(climate, { state: "resolved", direction: "higher", recordedAt: old });
    archiveBothPasses();
    const rows = database.db.prepare("SELECT state FROM adaptive_climate_episode_revisions ORDER BY revision");
    expect(rows.all()).toEqual([{ state: "candidate" }, { state: "resolved" }]);
    retireAdaptiveHistory(database, now + 367 * day);
    expect(rows.all()).toEqual([{ state: "resolved" }]);
    retireAdaptiveHistory(database, now + 368 * day);
    expect(rows.all()).toEqual([]);
  });

  it("retires superseded artifacts while preserving champions, active findings, and retained hourly decisions", () => {
    const db = database.db;
    const model = db.prepare(`INSERT INTO adaptive_climate_artifacts VALUES (?, 'fixture/v1', ?, ?, 'fixture', '{}')`);
    for (const cutoff of [old, old + day, old + 2 * day]) model.run(climate.id, cutoff, cutoff);
    db.prepare(`INSERT INTO adaptive_climate_predictions
      (epoch_id,target_hour,issued_at,recorded_at,artifact_version,artifact_cutoff,input_digest,prediction)
      VALUES (?,?,?,?,'fixture/v1',?,'fixture',20)`).run(climate.id, now, now - 2000, now - 1000, old + day);
    const comparison = db.prepare(`INSERT INTO adaptive_reference_artifacts VALUES (?, 'fixture/v1', ?, ?, 'fixture', '{}')`);
    for (const cutoff of [old, old + day]) comparison.run(reference.id, cutoff, cutoff);
    db.prepare(`INSERT INTO adaptive_reference_decisions
      (epoch_id,target_hour,recorded_at,state,paired_hours,reason) VALUES (?,?,?,'normal',24,'paired')`)
      .run(reference.id, now - HOUR_MS, now);
    archiveBothPasses();
    const climateCutoffs = db.prepare("SELECT evaluated_through FROM adaptive_climate_artifacts ORDER BY evaluated_through");
    expect(climateCutoffs.all()).toEqual([{ evaluated_through: old + day }, { evaluated_through: old + 2 * day }]);
    expect(db.prepare("SELECT count(*) AS count FROM adaptive_reference_artifacts").get()).toEqual({ count: 2 });

    record(climate, { state: "candidate", direction: "lower", recordedAt: old });
    database.updateSensor("target", { x: 2 });
    retireAdaptiveHistory(database, now + day);
    expect(climateCutoffs.all()).toHaveLength(2);
    record(climate, { state: "resolved", direction: "lower", recordedAt: now + day });
    retireAdaptiveHistory(database, now + 2 * day);
    expect(climateCutoffs.all()).toEqual([{ evaluated_through: old + day }]);
    expect(db.prepare("SELECT count(*) AS count FROM adaptive_climate_predictions").get()).toEqual({ count: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
