import type {
  AnalyticsQueryResponse,
  AnalyticsSeries,
  HomeElectricityPricePoint,
  PropertyElectricityPricePoint,
  MeasurementDefinition,
  Sensor,
  UnitSystem,
} from "@climate-twin/contracts";
import { analyticsExportBucketMs, ELECTRICITY_EXPORT_RATES, electricityExportRates, exportMeasurementValue } from "@climate-twin/contracts";
import { bucketIntervalRates } from "@climate-twin/analytics-kernel";
import { strToU8, zipSync } from "fflate";
import { displayUnit, measurementLabel, toDisplayValue } from "./measurements";
import { compareCodeUnits } from "./textOrder";
import { csvDocument } from "./csv";

export interface SensorExportLabels {
  localTime: string;
  utcTime: string;
  endTime?: string;
  sensorName: string;
  sensorId: string;
}

export interface SensorExportColumn {
  id: string;
  label: string;
  unit: string;
  precision: number;
  aggregation?: string;
}

export interface SensorExportRow {
  timestamp: string;
  localTimestamp: string;
  endTimestamp?: string;
  sensorId: string;
  sensorName: string;
  values: Record<string, number | null>;
}

export interface SensorExportTable {
  labels: SensorExportLabels;
  columns: SensorExportColumn[];
  rows: SensorExportRow[];
  generatedAt: string;
  range: AnalyticsQueryResponse["resolvedRange"];
  resolution: AnalyticsQueryResponse["resolution"];
  aggregation: string;
}

function localTimestampFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
}

function localTimestamp(value: string, formatter: Intl.DateTimeFormat): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  const parts = formatter.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  const zone = part("timeZoneName");
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}${zone ? ` ${zone}` : ""}`;
}

interface PropertyPriceExport {
  id: string;
  label: string;
  points: readonly (HomeElectricityPricePoint | PropertyElectricityPricePoint)[];
  rateLabels: Record<typeof ELECTRICITY_EXPORT_RATES[number], string>;
}

interface ExportMeasurementLabels {
  energyUsed: string;
  energyReading: string;
  sensorPrice: string;
  aggregations: Partial<Record<AnalyticsSeries["aggregation"], string>>;
}

interface ExportTableInput {
  result: Pick<AnalyticsQueryResponse, "series" | "resolvedRange" | "generatedAt" | "resolution">;
  propertyPrices?: PropertyPriceExport;
  sensors: readonly Sensor[];
  definitions: readonly MeasurementDefinition[];
  locale: string;
  units: UnitSystem;
  labels: SensorExportLabels;
  measurementLabels?: ExportMeasurementLabels;
}

function exportMeasurementLabel(definition: MeasurementDefinition, input: ExportTableInput, aggregation?: AnalyticsSeries["aggregation"]): string {
  const labels = input.measurementLabels;
  if (labels && definition.id === "energy") return aggregation === "delta" ? labels.energyUsed : labels.energyReading;
  if (labels && definition.id === "electricity_price" && input.propertyPrices) return labels.sensorPrice;
  return measurementLabel(definition, input.locale);
}

function exportMeasurementColumns(input: ExportTableInput, sensorPricePresent: boolean): SensorExportColumn[] {
  const aggregations = new Map(input.result.series.map((series) => [series.measurementId, series.aggregation]));
  const columns = input.definitions
    .filter(({ id }) => id !== "electricity_price" || !input.propertyPrices || sensorPricePresent)
    .map((definition): SensorExportColumn => {
      const aggregation = aggregations.get(definition.id);
      const aggregationLabel = aggregation && input.measurementLabels?.aggregations[aggregation];
      return {
        id: definition.id,
        label: exportMeasurementLabel(definition, input, aggregation),
        unit: displayUnit(definition, input.units),
        precision: definition.precision,
        ...(aggregationLabel ? { aggregation: aggregationLabel } : {}),
      };
    });
  const price = input.propertyPrices;
  if (price) columns.push(...ELECTRICITY_EXPORT_RATES.map((id) => ({ id, label: price.rateLabels[id], unit: "€/kWh", precision: 6 })));
  return columns;
}

function exportRow(options: {
  start: number;
  end?: number;
  source: { id: string; name: string };
  formatter: Intl.DateTimeFormat;
}): SensorExportRow {
  const timestamp = new Date(options.start).toISOString();
  return {
    timestamp,
    localTimestamp: localTimestamp(timestamp, options.formatter),
    ...(options.end === undefined ? {} : { endTimestamp: new Date(options.end).toISOString() }),
    sensorId: options.source.id,
    sensorName: options.source.name,
    values: {},
  };
}

function measurementRows(input: ExportTableInput, formatter: Intl.DateTimeFormat): Map<number, Map<string, SensorExportRow>> {
  const definitions = new Map(input.definitions.map((definition) => [definition.id, definition]));
  const sensors = new Map(input.sensors.map((sensor) => [sensor.id, sensor]));
  const bucketMs = analyticsExportBucketMs(input.result.resolution);
  const { start, end } = input.result.resolvedRange;
  const rows = new Map<number, Map<string, SensorExportRow>>();
  for (const series of input.result.series) {
    const sensor = sensors.get(series.entityId);
    const definition = definitions.get(series.measurementId);
    if (!sensor || !definition) continue;
    for (const point of series.points) {
      const value = exportMeasurementValue(series, point);
      if (value === null || !Number.isFinite(value)) continue;
      const timestamp = Date.parse(point.timestamp);
      const period = rows.get(timestamp) ?? new Map<string, SensorExportRow>();
      const row = period.get(sensor.id) ?? exportRow({
        source: sensor,
        formatter,
        start: bucketMs ? Math.max(timestamp, Date.parse(start)) : timestamp,
        ...(bucketMs ? { end: Math.min(timestamp + bucketMs, Date.parse(end)) } : {}),
      });
      row.values[definition.id] = toDisplayValue(value, definition, input.units);
      period.set(sensor.id, row);
      rows.set(timestamp, period);
    }
  }
  return rows;
}

function appendPropertyPrices(options: {
  price: PropertyPriceExport;
  rows: Map<number, Map<string, SensorExportRow>>;
  result: ExportTableInput["result"];
  formatter: Intl.DateTimeFormat;
}): void {
  const { price, rows, result, formatter } = options;
  const start = Date.parse(result.resolvedRange.start);
  const end = Date.parse(result.resolvedRange.end);
  const bucketMs = analyticsExportBucketMs(result.resolution);
  const intervals = price.points.map((point) => ({
    start: Date.parse(point.startAt),
    end: Date.parse(point.endAt),
    rates: electricityExportRates(point),
  })).filter((window) => window.start < end && window.end > start && window.end > window.start);
  const windows = bucketMs
    ? bucketIntervalRates(intervals, { start, end, bucketMs })
    : new Map(intervals.map((interval) => [interval.start, interval]));
  for (const [timestamp, window] of windows) {
    if (window.rates.effective_price == null) continue;
    const period = rows.get(timestamp) ?? new Map<string, SensorExportRow>();
    if (!bucketMs || period.size === 0) {
      const row = exportRow({ start: window.start, end: window.end, source: { id: price.id, name: price.label }, formatter });
      period.set(price.id, row);
      Object.assign(row.values, window.rates);
    } else {
      for (const row of period.values()) Object.assign(row.values, window.rates);
    }
    rows.set(timestamp, period);
  }
}

export function buildSensorExportTable(input: ExportTableInput): SensorExportTable {
  const formatter = localTimestampFormatter(input.result.resolvedRange.timezone);
  const byPeriod = measurementRows(input, formatter);
  if (input.propertyPrices) appendPropertyPrices({ price: input.propertyPrices, rows: byPeriod, result: input.result, formatter });
  const rows = [...byPeriod].sort(([left], [right]) => left - right).flatMap(([, period]) => [...period.values()]);
  return {
    labels: input.labels,
    columns: exportMeasurementColumns(input, rows.some((row) => row.values.electricity_price != null)),
    rows,
    generatedAt: input.result.generatedAt,
    range: input.result.resolvedRange,
    resolution: input.result.resolution,
    aggregation: [...new Set(input.result.series.map(({ aggregation }) => aggregation))].join("-") || "prices",
  };
}

function columnHeading(column: SensorExportColumn): string {
  const label = column.aggregation ? `${column.label} · ${column.aggregation}` : column.label;
  return column.unit ? `${label} (${column.unit})` : label;
}

export function sensorExportCsv(table: SensorExportTable): string {
  const rows: Array<Array<string | number | null>> = [[
    table.labels.localTime,
    table.labels.utcTime,
    ...(table.labels.endTime ? [table.labels.endTime] : []),
    table.labels.sensorName,
    table.labels.sensorId,
    ...table.columns.map(columnHeading),
  ]];
  for (const row of table.rows) {
    rows.push([
      row.localTimestamp,
      row.timestamp,
      ...(table.labels.endTime ? [row.endTimestamp ?? null] : []),
      row.sensorName,
      row.sensorId,
      ...table.columns.map((column) => row.values[column.id] ?? null),
    ]);
  }
  return csvDocument(rows);
}

function cleanXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function excelColumn(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + value % 26) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

function inlineCell(reference: string, value: string, style = 0): string {
  return `<c r="${reference}" t="inlineStr"${style ? ` s="${style}"` : ""}><is><t xml:space="preserve">${cleanXml(value)}</t></is></c>`;
}

function numericCell(reference: string, value: number | null): string {
  return value !== null && Number.isFinite(value) ? `<c r="${reference}"><v>${value}</v></c>` : `<c r="${reference}"/>`;
}

function worksheetXml(table: SensorExportTable): string {
  const headers = [
    table.labels.localTime,
    table.labels.utcTime,
    ...(table.labels.endTime ? [table.labels.endTime] : []),
    table.labels.sensorName,
    table.labels.sensorId,
    ...table.columns.map(columnHeading),
  ];
  const lastColumn = excelColumn(headers.length - 1);
  const lastRow = Math.max(1, table.rows.length + 1);
  const widths = headers.map((header, index) => {
    const width = index < 2 ? 27 : index < 4 ? 23 : Math.min(30, Math.max(14, header.length + 3));
    return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
  }).join("");
  const header = headers.map((value, index) => inlineCell(`${excelColumn(index)}1`, value, 1)).join("");
  const rows = table.rows.map((row, rowIndex) => {
    const number = rowIndex + 2;
    const identifiers = [
      row.localTimestamp,
      row.timestamp,
      ...(table.labels.endTime ? [row.endTimestamp ?? ""] : []),
      row.sensorName,
      row.sensorId,
    ];
    const cells = [
      ...identifiers.map((value, index) => inlineCell(`${excelColumn(index)}${number}`, value)),
      ...table.columns.map((column, index) => numericCell(
        `${excelColumn(index + identifiers.length)}${number}`,
        row.values[column.id] ?? null,
      )),
    ];
    return `<row r="${number}">${cells.join("")}</row>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:${lastColumn}${lastRow}"/>
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="15"/>
  <cols>${widths}</cols>
  <sheetData><row r="1" ht="24" customHeight="1">${header}</row>${rows}</sheetData>
  <autoFilter ref="A1:${lastColumn}${lastRow}"/>
  <pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>
</worksheet>`;
}

const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2"><numFmt numFmtId="164" formatCode="0.0"/><numFmt numFmtId="165" formatCode="0.000"/></numFmts>
  <fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
  <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F5F92"/><bgColor indexed="64"/></patternFill></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>
</styleSheet>`;

function safeSheetName(value: string): string {
  const cleaned = value.replace(/[\\/*?:[\]]/gu, " ").trim();
  return (cleaned || "Sensor data").slice(0, 31);
}

export function sensorExportXlsx(table: SensorExportTable, requestedSheetName: string): Uint8Array {
  const sheetName = safeSheetName(requestedSheetName);
  const generatedAt = Number.isFinite(Date.parse(table.generatedAt)) ? table.generatedAt : new Date().toISOString();
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`),
    "docProps/core.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Stugu</dc:creator><cp:lastModifiedBy>Stugu</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${cleanXml(generatedAt)}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${cleanXml(generatedAt)}</dcterms:modified></cp:coreProperties>`),
    "docProps/app.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Stugu</Application><AppVersion>1.0</AppVersion></Properties>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets><sheet name="${cleanXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="191029"/></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    "xl/styles.xml": strToU8(stylesXml),
    "xl/worksheets/sheet1.xml": strToU8(worksheetXml(table)),
  };
  return zipSync(files, { level: 6 });
}

export function mergeAnalyticsResponses(responses: readonly AnalyticsQueryResponse[], requestId: string): AnalyticsQueryResponse {
  const first = responses[0];
  if (!first) throw new Error("No analytics responses were returned");
  const series = responses.flatMap((response) => response.series);
  const summaries = responses.flatMap((response) => response.summaries);
  const coverage = summaries.length > 0
    ? summaries.reduce((sum, summary) => sum + summary.coverage, 0) / summaries.length
    : 0;
  const warnings = [...new Map(responses.flatMap((response) => response.warnings)
    .map((warning) => [`${warning.code}\u0000${warning.message}`, warning])).values()];
  return {
    ...first,
    requestId,
    series,
    summaries,
    quality: {
      coverage,
      seriesCount: series.length,
      sampleCount: summaries.reduce((sum, summary) => sum + summary.count, 0),
      excludedSampleCount: responses.reduce((sum, response) => sum + response.quality.excludedSampleCount, 0),
      includedQualities: [...new Set(responses.flatMap((response) => response.quality.includedQualities))],
      lowCoverageSeries: summaries.filter((summary) => summary.coverage < 0.75).length,
    },
    provenance: responses.flatMap((response) => response.provenance),
    warnings,
    generatedAt: responses.map((response) => response.generatedAt).sort(compareCodeUnits).at(-1) ?? first.generatedAt,
  };
}
