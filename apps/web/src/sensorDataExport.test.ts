import { describe, expect, it } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import readXlsxFile from "read-excel-file/node";
import type { AnalyticsQueryResponse } from "@climate-twin/contracts";
import { createDemoState } from "./domain";
import {
  buildSensorExportTable,
  mergeAnalyticsResponses,
  sensorExportCsv,
  sensorExportXlsx,
} from "./sensorDataExport";

function response(): AnalyticsQueryResponse {
  const timestamp = "2026-07-01T12:00:00.000Z";
  const provenance = {
    algorithmKey: "analytics-bucket-rollup",
    algorithmVersion: "1.0.0",
    generatedAt: timestamp,
    inputStart: timestamp,
    inputEnd: "2026-07-01T12:15:00.000Z",
    sourceIds: ["sensor-1"],
    archiveState: "not-configured" as const,
  };
  const summary = (measurementId: string, unit: string, value: number) => ({
    entityId: "sensor-1",
    measurementId,
    canonicalUnit: unit,
    count: 1,
    coverage: 1,
    minimum: value,
    maximum: value,
    mean: value,
    median: value,
    standardDeviation: 0,
    medianAbsoluteDeviation: 0,
    p05: value,
    p95: value,
  });
  const series = (measurementId: string, unit: string, value: number) => ({
    entityId: "sensor-1",
    entityLabel: "=SUM(1,2)",
    measurementId,
    canonicalUnit: unit,
    truthClass: "derived" as const,
    aggregation: "mean" as const,
    resolution: "15m" as const,
    points: [{ timestamp, value, minimum: value, maximum: value, sampleCount: 1, coverage: 1, qualityFlags: [] }],
    summary: summary(measurementId, unit, value),
    provenance,
  });
  return {
    apiVersion: "1.0",
    requestId: "export-1",
    dataMode: "demo",
    resolvedRange: { start: timestamp, end: "2026-07-01T12:15:00.000Z", timezone: "Europe/Helsinki" },
    resolution: "15m",
    series: [series("temperature", "°C", 20.25), series("humidity", "%", 52)],
    summaries: [summary("temperature", "°C", 20.25), summary("humidity", "%", 52)],
    quality: { coverage: 1, seriesCount: 2, sampleCount: 2, excludedSampleCount: 0, includedQualities: ["good"], lowCoverageSeries: 0 },
    provenance: [provenance, provenance],
    warnings: [],
    generatedAt: timestamp,
    cache: { hit: false, keyVersion: "analytics-query-v2" },
  };
}

function table() {
  const state = createDemoState();
  const sensor = { ...state.sensors[0]!, id: "sensor-1", name: "=SUM(1,2)" };
  const definitions = state.measurementDefinitions.filter((definition) => ["temperature", "humidity"].includes(definition.id));
  return buildSensorExportTable({
    result: response(),
    sensors: [sensor],
    definitions,
    locale: "en",
    units: "metric",
    labels: { localTime: "Home time", utcTime: "UTC timestamp", sensorName: "Sensor name", sensorId: "Sensor ID" },
  });
}

describe("sensor data export", () => {
  it("aligns multiple measurements into one row per sensor and time bucket", () => {
    const exportTable = table();
    expect(exportTable.rows).toHaveLength(1);
    expect(exportTable.rows[0]).toMatchObject({
      localTimestamp: "2026-07-01 15:00:00 GMT+03:00",
      sensorName: "=SUM(1,2)",
      values: { temperature: 20.25, humidity: 52 },
    });
    expect(exportTable.columns.map((column) => column.label)).toEqual(["Temperature", "Humidity"]);
  });

  it("writes formula-safe CSV and a single styled Excel worksheet", async () => {
    const exportTable = table();
    const csv = sensorExportCsv(exportTable);
    expect(csv).toContain("Home time,UTC timestamp,Sensor name,Sensor ID,Temperature (°C),Humidity (%)");
    expect(csv).toContain("\"'=SUM(1,2)\"");

    const workbook = unzipSync(sensorExportXlsx(exportTable, "Sensor data"));
    expect(Object.keys(workbook)).toContain("xl/worksheets/sheet1.xml");
    const sheet = strFromU8(workbook["xl/worksheets/sheet1.xml"]!);
    const workbookXml = strFromU8(workbook["xl/workbook.xml"]!);
    expect(workbookXml).toContain('sheet name="Sensor data"');
    expect(sheet).toContain("<autoFilter");
    expect(sheet).toContain("=SUM(1,2)");
    expect(sheet).not.toContain("<f>");
    expect(sheet).toContain("<v>20.25</v>");
    await expect(readXlsxFile(Buffer.from(sensorExportXlsx(exportTable, "Sensor data")))).resolves.toEqual([{
      sheet: "Sensor data",
      data: [
        ["Home time", "UTC timestamp", "Sensor name", "Sensor ID", "Temperature (°C)", "Humidity (%)"],
        ["2026-07-01 15:00:00 GMT+03:00", "2026-07-01T12:00:00.000Z", "=SUM(1,2)", "sensor-1", 20.25, 52],
      ],
    }]);
  });

  it("exports a price-only selection with negative prices and preserves numeric Excel cells", async () => {
    const result = response();
    const definition = createDemoState().measurementDefinitions.find((item) => item.id === "electricity_price")!;
    const startAt = "2026-07-01T11:55:00.000Z";
    const endAt = "2026-07-01T12:05:00.000Z";
    const exportTable = buildSensorExportTable({
      result: { ...result, series: [], resolution: "raw" },
      sensors: [],
      definitions: [definition],
      locale: "en",
      units: "metric",
      labels: { ...table().labels, endTime: "UTC interval end" },
      propertyPrices: {
        id: "property-1",
        label: "Property electricity price",
        rateLabels: { spot_price: "Spot price", spot_margin: "Retailer margin", effective_price: "Effective price" },
        points: [
          { startAt, endAt, effectivePriceCentsPerKwh: -0.024, effectivePriceEurPerKwh: -0.00024, fetchedAt: startAt },
          { startAt: result.resolvedRange.end, endAt: "2026-07-01T12:30:00.000Z", effectivePriceCentsPerKwh: 9, effectivePriceEurPerKwh: 0.09, fetchedAt: startAt },
        ],
      },
    });

    expect(exportTable.rows).toHaveLength(1);
    expect(exportTable.rows[0]).toMatchObject({
      timestamp: startAt,
      endTimestamp: endAt,
      values: { spot_price: null, spot_margin: null, effective_price: -0.00024 },
    });
    expect(sensorExportCsv(exportTable)).toContain(",Property electricity price,property-1,,,-0.00024\r\n");
    const [sheet] = await readXlsxFile(Buffer.from(sensorExportXlsx(exportTable, "Prices")));
    expect(sheet?.data[1]?.at(-1)).toBe(-0.00024);
  });

  it("joins usage, time-weighted spot price, and margin in the selected buckets", () => {
    const state = createDemoState();
    const result = response();
    const reading = result.series[0]!.points[0]!;
    const start = "2026-07-01T12:05:00.000Z";
    const end = "2026-07-01T14:00:00.000Z";
    const price = (startAt: string, endAt: string, raw: number, margin: number) => ({
      propertyId: "property-1", startAt, endAt, rawPriceCentsPerKwh: raw,
      spotMarginCentsPerKwh: margin, effectivePriceCentsPerKwh: raw + margin,
      effectivePriceEurPerKwh: (raw + margin) / 100, fetchedAt: startAt,
    });
    const exportTable = buildSensorExportTable({
      result: {
        ...result,
        resolvedRange: { ...result.resolvedRange, start, end },
        resolution: "1h",
        series: [
          { ...result.series[0]!, measurementId: "energy", aggregation: "delta", points: [
            { ...reading, value: 0.24, consumptionKwh: 0.32 },
            { ...reading, timestamp: "2026-07-01T13:00:00.000Z", value: 0.08, consumptionKwh: 0 },
          ] },
          { ...result.series[1]!, points: [
            { ...reading, value: 52.125 },
            { ...reading, timestamp: "2026-07-01T14:00:00.000Z", value: null },
          ] },
        ],
      },
      sensors: [{ ...state.sensors[0]!, id: "sensor-1" }],
      definitions: state.measurementDefinitions.filter(({ id }) => id === "energy" || id === "humidity"),
      locale: "en",
      units: "metric",
      labels: { ...table().labels, endTime: "UTC interval end" },
      measurementLabels: { energyUsed: "Electricity used", energyReading: "Energy meter reading", sensorPrice: "Sensor price", aggregations: {} },
      propertyPrices: {
        id: "property-1", label: "Property price",
        rateLabels: { spot_price: "Spot price", spot_margin: "Retailer margin", effective_price: "Effective price" },
        points: [
          price("2026-07-01T12:00:00.000Z", "2026-07-01T12:15:00.000Z", -5, 0),
          price("2026-07-01T12:15:00.000Z", "2026-07-01T13:00:00.000Z", 5, 1),
          price("2026-07-01T13:00:00.000Z", "2026-07-01T13:15:00.000Z", 0, 0),
        ],
      },
    });
    expect(exportTable.rows).toHaveLength(2);
    expect(exportTable.rows[0]).toMatchObject({
      timestamp: start, endTimestamp: "2026-07-01T13:00:00.000Z",
      values: { humidity: 52.125, energy: 0.32 },
    });
    expect(exportTable.rows[0]?.values.spot_price).toBeCloseTo((-0.05 * 10 + 0.05 * 45) / 55, 10);
    expect(exportTable.rows[0]?.values.spot_margin).toBeCloseTo(0.01 * 45 / 55, 10);
    expect(exportTable.rows[0]?.values.effective_price).toBeCloseTo((-0.05 * 10 + 0.06 * 45) / 55, 10);
    expect(exportTable.rows[1]?.values).toEqual({ energy: 0 });
    expect(sensorExportCsv(exportTable)).toContain("Electricity used (kWh)");
  });

  it("merges safe query batches without losing series or warnings", () => {
    const first = response();
    const second = {
      ...response(),
      requestId: "export-2",
      series: response().series.map((series) => ({ ...series, entityId: "sensor-2", entityLabel: "Bedroom" })),
      summaries: response().summaries.map((summary) => ({ ...summary, entityId: "sensor-2" })),
      warnings: [{ code: "LOW_COVERAGE", message: "Some buckets have low coverage." }],
    };
    const merged = mergeAnalyticsResponses([first, second], "merged");
    expect(merged.requestId).toBe("merged");
    expect(merged.series).toHaveLength(4);
    expect(merged.quality.seriesCount).toBe(4);
    expect(merged.warnings).toEqual(second.warnings);
  });
});
