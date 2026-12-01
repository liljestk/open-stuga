import { withSignal } from "@climate-twin/contracts";
import type {
  AnalyticsCoverageRequest,
  AnalyticsCoverageResponse,
  AnalyticsQueryRequest,
  AnalyticsQueryResponse,
  MeasurementDefinition,
  Sensor,
} from "@climate-twin/contracts";
import {
  AnalyticsQueryError,
  buildAnalyticsResponse,
} from "./analytics-query.js";
import {
  buildAnalyticsResponseFromRollup,
  planAnalyticsRollup,
  planSummaryRollup,
} from "./rollup-plan.js";
import type { HybridTelemetryReader } from "../../timeseries/read-facade.js";
import { mapWithConcurrency } from "../../timeseries/read-support.js";
import { analyticsCoverageResponse } from "./scope.js";

const DEFAULT_SOURCE_POINT_LIMIT = 250_000;

interface AnalyticsReadOptions {
  /** Require verified lineage in coordinated migration rehearsals. */
  lineage?: "verified";
  signal?: AbortSignal;
}

export async function executeAnalyticsCoverage(input: AnalyticsReadOptions & {
  request: AnalyticsCoverageRequest; sensors: readonly Sensor[]; telemetryReader: HybridTelemetryReader;
}): Promise<AnalyticsCoverageResponse> {
  const { request, sensors, telemetryReader, signal } = input;
  telemetryReader.requireAnalyticsDataMode(request.dataMode);
  const coverage = await telemetryReader.measurementCoverage({
    sensorIds: sensors.map((sensor) => sensor.id), metrics: request.measurementIds, ...withSignal(signal),
    ...(input.lineage === "verified" ? { dataMode: request.dataMode } : {}),
  });
  telemetryReader.requireAnalyticsDataMode(request.dataMode);
  return analyticsCoverageResponse(request, sensors, coverage);
}

export interface ExecuteAnalyticsQueryInput extends AnalyticsReadOptions {
  request: AnalyticsQueryRequest;
  sensors: readonly Sensor[];
  definitions: readonly MeasurementDefinition[];
  telemetryReader: HybridTelemetryReader;
  generatedAt: string;
  sourcePointLimit?: number;
  /** Long-run reporting interval per series key (`analyticsSeriesKey`), for coverage. */
  expectedIntervalSeconds?: ReadonlyMap<string, number>;
}

export async function executeAnalyticsQuery(
  input: ExecuteAnalyticsQueryInput,
): Promise<AnalyticsQueryResponse> {
  input.telemetryReader.requireAnalyticsDataMode(input.request.dataMode);
  const lineage = input.lineage === "verified" ? { dataMode: input.request.dataMode } : {};
  const entities = input.sensors.map((sensor) => ({ id: sensor.id, label: sensor.name }));
  const rollupPlan = planAnalyticsRollup({
    request: input.request,
    definitions: [...input.definitions],
    entities,
  });
  if (rollupPlan) {
    // Summary base buckets are read with the display buckets, so ordered
    // series share one pass over their stored states.
    const summary = planSummaryRollup(rollupPlan);
    const rollup = await input.telemetryReader.measurementAnalyticsRollup({
      ...rollupPlan,
      ...(summary ? { summary } : {}),
      ...lineage,
      ...withSignal(input.signal),
    });
    input.telemetryReader.requireAnalyticsDataMode(input.request.dataMode);
    if (rollup) {
      return buildAnalyticsResponseFromRollup({
        request: input.request,
        definitions: [...input.definitions],
        entities,
        plan: rollupPlan,
        rollup: rollup.result,
        summaryRollup: rollup.result.summary ?? null,
        ...(input.expectedIntervalSeconds ? { expectedIntervalSeconds: input.expectedIntervalSeconds } : {}),
        archiveState: rollup.archiveState,
        generatedAt: input.generatedAt,
      });
    }
  }
  const sourcePointLimit = input.sourcePointLimit ?? DEFAULT_SOURCE_POINT_LIMIT;
  const boundaryReads = input.request.resolution === "raw" ? [] : await mapWithConcurrency(
    input.sensors.flatMap((sensor) => input.definitions.flatMap((definition) =>
      definition.id === "energy" || definition.id === "power" ? [{ sensor, metric: definition.id }] : [])),
    4,
    async ({ sensor, metric }) => input.telemetryReader.measurementBoundarySamples({
      sensorId: sensor.id, metric: metric as "energy" | "power",
      from: input.request.range.start, to: input.request.range.end,
      qualities: input.request.qualityFilter?.include ?? ["good", "estimated", "stale"],
      ...lineage,
      ...withSignal(input.signal),
    }),
  );
  input.telemetryReader.requireAnalyticsDataMode(input.request.dataMode);
  const read = await input.telemetryReader.measurementWindow({
    sensorIds: input.sensors.map((sensor) => sensor.id),
    metrics: input.definitions.map((definition) => definition.id),
    from: input.request.range.start,
    to: new Date(Date.parse(input.request.range.end) - 1).toISOString(),
    limit: sourcePointLimit,
    ...lineage,
    ...withSignal(input.signal),
  });
  input.telemetryReader.requireAnalyticsDataMode(input.request.dataMode);
  if (read.records.length >= sourcePointLimit) {
    throw new AnalyticsQueryError(
      422,
      "ANALYTICS_SOURCE_POINT_LIMIT_EXCEEDED",
      `The source window reached the ${sourcePointLimit}-point limit`,
    );
  }
  const response = await buildAnalyticsResponse({
    request: input.request,
    samples: read.records,
    ...(input.expectedIntervalSeconds ? { expectedIntervalSeconds: input.expectedIntervalSeconds } : {}),
    consumptionBoundarySamples: boundaryReads.flatMap((boundary) => boundary?.records ?? []),
    definitions: [...input.definitions],
    entities,
    archiveState: boundaryReads.some((boundary) => boundary?.provenance.archiveState === "failed") ? "failed"
      : boundaryReads.some((boundary) => boundary?.provenance.archiveState === "not-ready") ? "not-ready"
      : read.provenance.archiveState,
    generatedAt: input.generatedAt,
  });
  input.telemetryReader.requireAnalyticsDataMode(input.request.dataMode);
  return response;
}
