import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ClimateDatabase } from "../src/db.js";
import { prepareMeasurementModeIdentity } from "../src/db/migrations/measurement-mode-identity.js";
import { analyticsMeasurementReadOptions } from "../src/analytics/query/measurement-lineage.js";

const config = (lineage?: string) => loadConfig({ NODE_ENV: "test", DATABASE_PATH: ":memory:",
  ...(lineage === undefined ? {} : { ANALYTICS_MEASUREMENT_LINEAGE: lineage }) });

describe("Analytics measurement lineage selection", () => {
  it.each([undefined, "verified"] as const)("keeps mode-scoped storage explicit (%s)", async (lineage) => {
    const runtime = createApi({ config: config(lineage), startBackground: false });
    const { database, app } = runtime;
    try {
      const house = database.getHouse("house-main")!;
      const sensor = database.createSensor({ id: "fixture-room", houseId: house.id, floorId: house.floors[0]!.id, name: "Reading room thermometer",
        room: "Reading room", model: "Fixture", x: 1, y: 1, z: 1, enabled: true, tags: [] });
      database.activateRealDataMode();
      const epoch = Date.now() - 3 * 3_600_000;
      const at = (hours: number) => new Date(epoch + hours * 3_600_000).toISOString();
      database.insertMeasurementSamples([{ sensorId: sensor.id, metric: "temperature", value: 21, timestamp: at(1),
        canonicalUnit: "°C", source: "api", quality: "good" }]);
      database.db.prepare(`INSERT INTO measurement_samples (sensor_id,metric,timestamp,source,value,canonical_unit,quality)
        VALUES (?, 'temperature', ?, 'api', 36, '°C', 'good')`).run(sensor.id, at(0));
      const coverage = { apiVersion: "1.0", dataMode: "live", requestId: "fixture", measurementIds: ["temperature"],
        scope: { kind: "house", id: house.id, entityIds: [sensor.id] } };
      const analytics = { ...coverage, range: { start: at(-1), end: at(2), timezone: "UTC" }, resolution: "raw", aggregation: "default" };
      const readCoverage = () => request(app).post("/api/v2/analytics/coverage").send(coverage);
      const readAnalytics = () => request(app).post("/api/v2/analytics/query").send(analytics);
      if (lineage === "verified") {
        const blocked = await Promise.all([readCoverage().expect(503), readAnalytics().expect(503)]);
        expect(blocked.map(({ body }) => body.error.code)).toEqual(Array(2).fill("ANALYTICS_VERIFIED_STORAGE_UNREADY"));
      }
      prepareMeasurementModeIdentity(database.db);
      const result = await readAnalytics().expect(200);
      expect(result.body.series[0].points.map(({ value }: { value: number }) => value)).toEqual(lineage === "verified" ? [21] : [36, 21]);
      expect((await readCoverage().expect(200)).body.range.start).toBe(lineage === "verified" ? at(1) : at(0));
      expect((await readAnalytics().expect(200)).body.cache.hit).toBe(true);
      if (lineage === "verified") {
        database.db.exec("DROP INDEX measurement_samples_verified_identity");
        // The metadata flag alone cannot authorize an old cached answer.
        await readAnalytics().expect(503);
      }
    } finally { await runtime.close(); }
  });

  it("requires a configured archive to be accessible and prepared", async () => {
    const database = new ClimateDatabase(":memory:");
    try {
      prepareMeasurementModeIdentity(database.db);
      const hasPreparedMeasurementIdentity = vi.fn().mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error("fixture archive unavailable")).mockResolvedValueOnce(true);
      const storage = { database, config: config("verified"), timeseries: { hasPreparedMeasurementIdentity } };
      await expect(analyticsMeasurementReadOptions(storage)).rejects.toMatchObject({ status: 503, code: "ANALYTICS_VERIFIED_STORAGE_UNREADY" });
      await expect(analyticsMeasurementReadOptions(storage)).rejects.toMatchObject({ status: 503, code: "ANALYTICS_VERIFIED_STORAGE_UNREADY" });
      await expect(analyticsMeasurementReadOptions(storage)).resolves.toEqual({ lineage: "verified" });
    } finally { database.close(); }
  });
});
