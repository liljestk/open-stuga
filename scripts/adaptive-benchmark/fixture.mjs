import { HOUR_MS } from "../../apps/api/dist/analytics/forecast/models.js";
import { adaptiveQualificationWindow } from "../../apps/api/dist/analytics/adaptive-monitoring/evidence.js";

export const BENCHMARK_HOME = "adaptive-benchmark-home";
export const BENCHMARK_STREAMS = 32;
const ACTOR = "synthetic-adaptive-benchmark";
const HOUR_SEAL_DELAY_MS = 2_000;

function addSensors(database) {
  const floors = database.getHouse("house-main").floors;
  const home = database.createHouse({ id: BENCHMARK_HOME, name: "Benchmark Home", timezone: "UTC", floors });
  database.updateHouse(home.id, { location: { latitude: 60.25, longitude: 24.75 } });
  return Array.from({ length: BENCHMARK_STREAMS }, (_, index) => {
    const id = `benchmark-thermometer-${String(index).padStart(2, "0")}`;
    database.createSensor({
      id, houseId: home.id, floorId: home.floors[0].id, name: `Synthetic thermometer ${index + 1}`,
      room: "Benchmark room", x: 1, y: 1, z: 1, tags: [], enabled: true, model: "Synthetic",
      temperatureEntityId: `sensor.${id}`,
    });
    return id;
  });
}

function seedEpochHistory(database, { sensorIds, from, to }) {
  const evidence = database.db.prepare(`INSERT INTO adaptive_hourly_evidence
    (epoch_id, hour, captured_at, value, coverage, observation_source) VALUES (?, ?, ?, ?, 1, 'api')`);
  const weather = database.db.prepare(`INSERT INTO adaptive_weather_hours
    (epoch_id, hour, temperature_c, observed_at, fetched_at, recorded_at, source) VALUES (?, ?, ?, ?, ?, ?, 'open-meteo-current')`);
  sensorIds.forEach((sensorId, sensorIndex) => {
    const epoch = database.ensureAdaptiveEvidenceEpoch({ houseId: BENCHMARK_HOME, sensorId,
      metric: "temperature", dataMode: "live", purpose: "climate" });
    if (!epoch || Date.parse(epoch.effectiveAt) !== from) throw new Error("Fixture epoch was not established");
    let indoor = 17;
    for (let time = from; time < to; time += HOUR_MS) {
      const index = (time - from) / HOUR_MS;
      const outdoor = 5 + 9 * Math.sin(index / 26) + 3 * Math.sin(index / 11);
      const value = sensorIndex < 3
        ? indoor + sensorIndex * 0.15
        : 19 + index / 144 + 2.5 * Math.sin(index * Math.PI / 12) + sensorIndex * 0.02;
      evidence.run(epoch.id, time, time + HOUR_MS + HOUR_SEAL_DELAY_MS, value);
      if (sensorIndex < 3) {
        const stamp = new Date(time).toISOString();
        weather.run(epoch.id, time, outdoor, stamp, stamp, stamp);
      }
      indoor = 0.85 * indoor + 0.15 * (outdoor + 12);
    }
  });
}

export function seedAdaptiveBenchmark(database, { mode, anchor }) {
  const window = adaptiveQualificationWindow(anchor - 28 * 24 * HOUR_MS);
  const start = new Date(window.from).toISOString();
  database.activateRealDataMode();
  const sensorIds = addSensors(database);
  const scope = { houseId: BENCHMARK_HOME, actorUserId: ACTOR };
  database.changeAdaptiveMonitoringSettings({ ...scope, change: { action: "set-mode", dataMode: "live", mode: "shadow", baseRevision: 0 } });
  database.changeAdaptiveMonitoringSettings({ ...scope, change: {
    action: "set-reference-groups", dataMode: "live", baseRevision: 1,
    referenceGroups: [{ targetSensorId: sensorIds[0], kind: "peers", referenceSensorIds: sensorIds.slice(1, 3), placement: "Same shelf" }],
  } });
  database.transaction(() => {
    // Set synthetic lineage before capturing the same sealed evidence for both modes.
    database.db.prepare("UPDATE metadata SET value = ? WHERE key = 'adaptive_evidence_observed_from'").run(start);
    database.db.prepare("UPDATE adaptive_configuration_generations SET changed_at = ?").run(start);
    database.db.prepare(`UPDATE adaptive_settings_revisions SET
      baseline_started_at = ?, updated_at = ?,
      reference_placement_digests = json_set(reference_placement_digests, ?, ?)
      WHERE house_id = ? AND revision = 2`).run(start, start, `$."${sensorIds[0]}".approvedAt`, start, BENCHMARK_HOME);
    seedEpochHistory(database, { sensorIds, ...window });
  });
  if (mode === "off") {
    database.changeAdaptiveMonitoringSettings({ ...scope, change: { action: "set-mode", dataMode: "live", mode: "off", baseRevision: 2 } });
  }
  return { sensorIds, seededHours: BENCHMARK_STREAMS * (window.to - window.from) / HOUR_MS, ingestFrom: anchor + HOUR_MS };
}
