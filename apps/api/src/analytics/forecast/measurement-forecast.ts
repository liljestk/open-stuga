import { withSignal, type DataMode, type ForecastPoint } from "@climate-twin/contracts";
import { ClimateDatabase } from "../../db.js";
import type { HybridTelemetryReader } from "../../timeseries/read-facade.js";
import { MeasurementForecastService, type MeasurementForecast } from "./service.js";
import { MeasurementValidationError } from "../../telemetry/ingest.js";
import { requireAnalyticsDataMode } from "../data-mode.js";
import { verifiedMeasurementReadScope, type AnalyticsMeasurementStorage } from "../query/measurement-lineage.js";

export interface MeasurementForecastOptions {
  sensorId: string;
  metric: string;
  hours?: number;
  telemetryReader?: HybridTelemetryReader;
  signal?: AbortSignal;
  dataMode?: DataMode;
}

export async function withForecastMeasurementScope<T>(
  storage: AnalyticsMeasurementStorage, signal: AbortSignal | undefined,
  run: (scope: { dataMode?: DataMode; signal?: AbortSignal }) => Promise<T>,
): Promise<T> {
  const scope = await verifiedMeasurementReadScope(storage, signal);
  const result = await run({ ...scope, ...withSignal(signal) });
  signal?.throwIfAborted();
  if (scope.dataMode !== undefined) requireAnalyticsDataMode(storage.database, scope.dataMode);
  return result;
}

/** A backtested forecast of one sensor measurement and the evaluation that decided whether to show it. */
export async function forecastMeasurement(
  database: ClimateDatabase,
  { telemetryReader, hours = 12, ...options }: MeasurementForecastOptions,
): Promise<MeasurementForecast> {
  return new MeasurementForecastService(database, telemetryReader).forecast({
    ...options, hours,
  });
}

/** Temperature and humidity forecast pairs for the v1 API, where both are available. */
export async function temperatureHumidityForecast(
  database: ClimateDatabase,
  options: Omit<MeasurementForecastOptions, "metric">,
): Promise<ForecastPoint[]> {
  const [temperature, humidity] = await Promise.all(["temperature", "humidity"].map(async (metric) => {
    try {
      return (await forecastMeasurement(database, { ...options, metric })).points;
    } catch (error) {
      if (error instanceof MeasurementValidationError) return [];
      throw error;
    }
  }));
  const humidityAt = new Map(humidity!.map((point) => [point.timestamp, point]));
  return temperature!.flatMap((point) => {
    const pair = humidityAt.get(point.timestamp);
    return pair ? [{
      sensorId: options.sensorId,
      timestamp: point.timestamp,
      temperature: point.value,
      humidity: pair.value,
      temperatureLow: point.low,
      temperatureHigh: point.high,
      humidityLow: pair.low,
      humidityHigh: pair.high,
    }] : [];
  });
}
