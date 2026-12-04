import request from "supertest";
import { expect, it, vi } from "vitest";
import { createApi } from "../src/app.js";
import { prepareMeasurementModeIdentity } from "../src/db/migrations/measurement-mode-identity.js";
import { config } from "./appTestSupport.js";

it("uses prepared verified measurements on the synchronous thermal HTTP routes", async () => {
  const runtime = createApi({ config: { ...config, analyticsMeasurementLineage: "verified" }, startBackground: false });
  try {
    const { database } = runtime;
    database.activateRealDataMode();
    const house = database.getHouse("house-main")!;
    const sensorId = "reading-room-climate";
    database.createSensor({
      id: sensorId, houseId: house.id, floorId: house.floors[0]!.id, room: "Reading room",
      name: "Reading room climate sensor", model: "Synthetic", x: 1, y: 1, z: 1, enabled: true, tags: [],
    });
    const from = "2026-07-14T08:00:00.000Z";
    const to = "2026-07-14T09:00:00.000Z";
    database.insertMeasurementSamples([
      { sensorId, metric: "temperature", timestamp: from, source: "api", value: 21, canonicalUnit: "°C", quality: "good" },
      { sensorId, metric: "humidity", timestamp: from, source: "api", value: 45, canonicalUnit: "%", quality: "good" },
    ]);
    database.db.prepare(`INSERT INTO measurement_samples (sensor_id,metric,timestamp,source,quality,value,canonical_unit)
      VALUES (?, 'temperature', ?, 'api', 'good', 38, '°C')`).run(sensorId, to);
    const v1 = (name: string) => request(runtime.app).get(`/api/v1/houses/${house.id}/${name}`).query({ sensorId, from, to });
    const v2 = (name: string) => request(runtime.app).get(`/api/v2/analytics/${name}`).query({ houseId: house.id, dataMode: "live" });
    for (const endpoint of [v1("thermal-simulation"), v1("thermal-isolation"), v1("moisture-response"),
      v2("thermal-isolation"), v2("moisture-response")]) {
      expect((await endpoint.expect(503)).body.error.code).toBe("ANALYTICS_VERIFIED_STORAGE_UNREADY");
    }

    prepareMeasurementModeIdentity(database.db);
    const simulated = await v1("thermal-simulation").expect(200);
    expect(simulated.body.simulation.calibration.quality).toMatchObject({ indoorSamples: 1, indoorRangeC: 0 });
    expect((await v1("thermal-isolation").expect(200)).body.isolation.entries).toEqual(expect.any(Array));
    expect((await v1("moisture-response").expect(200)).body.moistureResponse.entries).toEqual(expect.any(Array));
    for (const kind of ["thermal-isolation", "moisture-response"]) {
      expect((await v2(kind).expect(200)).body).toMatchObject({ state: "idle", result: null, artifact: null });
      await request(runtime.app).post(`/api/v2/analytics/${kind}`)
        .query({ houseId: house.id, dataMode: "live" }).expect(202);
      expect(await runtime.derivedAnalytics.drainOnce()).toBe(true);
      expect((await v2(kind).expect(200)).body).toMatchObject({ state: "ready", result: expect.any(Object) });
    }
  } finally {
    await runtime.close();
  }
});

it("discards a thermal simulation when the database activates live data during calibration", async () => {
  const runtime = createApi({ config: { ...config, analyticsMeasurementLineage: "verified" }, startBackground: false });
  try {
    prepareMeasurementModeIdentity(runtime.database.db);
    const read = runtime.telemetryReader.thermalMeasurementHistory.bind(runtime.telemetryReader);
    vi.spyOn(runtime.telemetryReader, "thermalMeasurementHistory").mockImplementationOnce(async (input) => {
      expect(input.dataMode).toBe("demo");
      const evidence = await read(input);
      runtime.database.activateRealDataMode();
      return evidence;
    });
    const response = await request(runtime.app).get("/api/v1/houses/house-main/thermal-simulation")
      .query({ sensorId: "sensor-01", from: "2026-07-14T08:00:00Z", to: "2026-07-14T09:00:00Z" }).expect(409);
    expect(response.body.error.code).toBe("ANALYTICS_DATA_MODE_MISMATCH");
  } finally {
    await runtime.close();
  }
});
