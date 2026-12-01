import { expect, it, vi } from "vitest";
import { ClimateDatabase } from "../src/db.js";
import { HybridTelemetryReader } from "../src/timeseries/read-facade.js";
import type { MeasurementSampleRecord } from "../src/timeseries/types.js";

it("uses a scoped archive fallback for thermal buckets and rejects a pending demo read after activation", async () => {
  const database = new ClimateDatabase(":memory:");
  try {
    const sensorId = database.listSensors()[0]!.id;
    const from = "2026-07-18T00:00:00.000Z";
    const to = "2026-07-18T01:00:00.000Z";
    const verified: MeasurementSampleRecord = {
      sensorId, metric: "temperature", timestamp: from, value: 18, canonicalUnit: "°C",
      source: "mock", quality: "good", dataMode: "demo",
    };
    const unclassified = { ...verified, source: "api", dataMode: null, value: 80 };
    const measurementWindow = vi.fn()
      .mockResolvedValueOnce([unclassified])
      .mockResolvedValueOnce([verified])
      .mockImplementationOnce(async () => {
        database.activateRealDataMode();
        return [verified];
      });
    const archive = {
      measurementHistory: vi.fn(async () => []),
      legacyReadingHistory: vi.fn(async () => []),
      outdoorTemperatureHistory: vi.fn(async () => []),
      measurementWindow,
      thermalMeasurementHistory: vi.fn(async () => [unclassified]),
    };
    const localRead = vi.spyOn(database, "thermalMeasurementHistoryAsync");
    const reader = new HybridTelemetryReader({ local: database, archive, localHistoryComplete: false });
    const query = { sensorId, metrics: ["temperature"], from, to, dataMode: "demo" } as const;
    await expect(reader.thermalMeasurementHistory(query)).rejects.toMatchObject({ code: "TELEMETRY_ARCHIVE_REQUIRED" });
    await expect(reader.thermalMeasurementHistory(query)).resolves.toMatchObject({
      records: [expect.objectContaining({ value: 18 })], provenance: { archiveState: "merged" },
    });
    await expect(reader.thermalMeasurementHistory(query)).rejects.toMatchObject({
      status: 409, code: "ANALYTICS_DATA_MODE_MISMATCH",
    });
    expect(archive.thermalMeasurementHistory).toHaveBeenCalledWith(expect.objectContaining({ dataMode: "demo" }));
    expect(measurementWindow).toHaveBeenCalledWith(expect.objectContaining({ dataMode: "demo" }));
    expect(localRead).toHaveBeenCalledWith(expect.objectContaining({ dataMode: "demo" }));
  } finally {
    database.close();
  }
});
