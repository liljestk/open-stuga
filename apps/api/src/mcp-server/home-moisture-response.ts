import { withSignal } from "@climate-twin/contracts";
import { outdoorLocationKey } from "../db.js";
import { runMcpThermalWork } from "./thermal-work.js";
import { mcpThermalDateRange, requireMcpHouse } from "./validation.js";
import {
  isMoistureResponseSensor,
  runMoistureResponseAsync,
} from "../analytics/thermal/moisture-response.js";
import { optionalToolString, requiredToolString } from "./arguments.js";
import {
  configuredHeatPumpConnectionIds,
  filterHeatPumpAffectedSampleMap,
  loadHeatPumpExclusionWindow,
} from "../analytics/heat-pump-evidence.js";
import type { McpRuntime } from "./runtime.js";
import { verifiedMeasurementReadScope } from "../analytics/query/measurement-lineage.js";
import { requireAnalyticsDataMode } from "../analytics/data-mode.js";
import { thermalMeasurementCoverage } from "../analytics/thermal/measurement-coverage.js";

export async function homeMoistureResponse(
  runtime: McpRuntime,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const { config, database, telemetryReader } = runtime;
  const house = requireMcpHouse(database, requiredToolString(args, "houseId"));
  const { from, to } = mcpThermalDateRange(
    optionalToolString(args, "from"),
    optionalToolString(args, "to"),
  );
  const candidates = database.listSensors(house.id).filter((sensor) => sensor.enabled);
  const scope = await verifiedMeasurementReadScope(runtime, signal);
  const coverage = await thermalMeasurementCoverage(telemetryReader, {
    sensorIds: candidates.map((sensor) => sensor.id),
    metrics: ["temperature", "humidity"],
    ...scope,
    ...withSignal(signal),
  });
  const temperatureSensors = new Set(
    coverage.filter((item) => item.metric === "temperature").map((item) => item.sensorId),
  );
  const humiditySensors = new Set(
    coverage.filter((item) => item.metric === "humidity").map((item) => item.sensorId),
  );
  const sensors = candidates.filter((sensor) => isMoistureResponseSensor(
    sensor,
    temperatureSensors.has(sensor.id),
    humiditySensors.has(sensor.id),
  ));
  if (sensors.length > 64) {
    throw new Error("Moisture response comparison supports at most 64 paired climate sensors");
  }

  const boundaryPaddingMs = 2 * 3_600_000;
  const result = await runMcpThermalWork({
    subjects: sensors,
    ...withSignal(signal),
    readOutdoor: (readSignal) => telemetryReader.outdoorTemperatureHistory({
      houseId: house.id,
      locationKey: outdoorLocationKey(house.location),
      from: new Date(Date.parse(from) - boundaryPaddingMs).toISOString(),
      to: new Date(Date.parse(to) + boundaryPaddingMs).toISOString(),
      limit: 50_000,
      ...withSignal(readSignal),
    }),
    readIndoor: (sensor, readSignal) => telemetryReader.thermalMeasurementHistory({
      sensorId: sensor.id,
      metrics: ["temperature", "humidity"],
      from,
      to,
      bucketMinutes: 5,
      limitPerMetric: 5_000,
      ...scope,
      ...withSignal(readSignal),
    }),
    complete: ({ indoor, outdoor }, completionSignal) => {
      const heatPumpWindow = loadHeatPumpExclusionWindow(database, {
        houseId: house.id,
        from,
        to,
        configuredConnectionIds: configuredHeatPumpConnectionIds(config.greeConnections, house.id),
        coverage: "model",
      });
      const filtered = filterHeatPumpAffectedSampleMap(new Map(sensors.map((sensor, index) => [
        sensor.id,
        indoor[index]!.records,
      ])), heatPumpWindow, 5 * 60_000);
      return runMoistureResponseAsync({
        house,
        sensors,
        indoorSamplesBySensor: filtered.samplesBySensor,
        outdoorSamples: outdoor.records,
        from,
        to,
        hvacExclusion: filtered.summary,
        ...(heatPumpWindow.summary.evidenceState === "not-present" ? {} : { passiveIntervals: heatPumpWindow.passiveIntervals }),
      }, withSignal(completionSignal));
    },
  });

  if (scope.dataMode) requireAnalyticsDataMode(database, scope.dataMode);
  return result;
}
