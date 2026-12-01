import type {
  DataMode,
  MeasurementSample,
  OpeningStateObservation,
  OutdoorConditions,
  OutdoorTemperatureSample,
  PropertyElectricityPricePoint,
  Reading,
} from "@climate-twin/contracts";
import type {
  ElectricityPriceRecord,
  LegacyReadingRecord,
  MeasurementCoverageRecord,
  MeasurementSampleRecord,
  OpeningStateRecord,
  OutdoorTemperatureRecord,
} from "./types.js";
import { compareCodeUnits } from "../text-order.js";

export type SourcedElectricityPrice = PropertyElectricityPricePoint & { source: string };

export function compareMeasurements(left: MeasurementSample, right: MeasurementSample): number {
  return compareCodeUnits(left.timestamp, right.timestamp)
    || compareCodeUnits(left.sensorId, right.sensorId)
    || compareCodeUnits(left.metric, right.metric)
    || compareCodeUnits(left.source, right.source);
}

export function compareReadings(left: Reading, right: Reading): number {
  return compareCodeUnits(left.timestamp, right.timestamp)
    || compareCodeUnits(left.sensorId, right.sensorId)
    || compareCodeUnits(left.source, right.source);
}

export function compareOutdoor(left: OutdoorTemperatureSample, right: OutdoorTemperatureSample): number {
  return compareCodeUnits(left.timestamp, right.timestamp)
    || compareCodeUnits(left.houseId, right.houseId)
    || compareCodeUnits(left.locationKey, right.locationKey)
    || compareCodeUnits(left.source, right.source);
}

export function compareElectricityPrices(left: SourcedElectricityPrice, right: SourcedElectricityPrice): number {
  return compareCodeUnits(left.startAt, right.startAt) || compareCodeUnits(left.source, right.source);
}

export function compareOpeningStates(left: OpeningStateObservation, right: OpeningStateObservation): number {
  return compareCodeUnits(left.observedAt, right.observedAt) || compareCodeUnits(left.id, right.id);
}

export const measurementKey = (record: MeasurementSample): string => (
  JSON.stringify([record.sensorId, record.metric, record.timestamp, record.source])
);
export function mergeMeasurementCoverage(records: readonly MeasurementCoverageRecord[]): MeasurementCoverageRecord[] {
  const merged = new Map<string, MeasurementCoverageRecord>();
  for (const { sensorId, metric, start, end } of records) {
    const key = JSON.stringify([sensorId, metric]);
    const current = merged.get(key);
    merged.set(key, current ? {
      sensorId,
      metric,
      start: current.start < start ? current.start : start,
      end: current.end > end ? current.end : end,
    } : { sensorId, metric, start, end });
  }
  return [...merged.values()].sort((left, right) =>
    compareCodeUnits(left.sensorId, right.sensorId) || compareCodeUnits(left.metric, right.metric));
}
export const readingKey = (record: Reading): string => (
  JSON.stringify([record.sensorId, record.timestamp, record.source])
);
export const outdoorKey = (record: OutdoorTemperatureSample): string => (
  JSON.stringify([record.houseId, record.locationKey, record.timestamp, record.source])
);
export const electricityPriceKey = (record: SourcedElectricityPrice): string => (
  JSON.stringify([record.propertyId, record.startAt])
);
export const openingStateKey = (record: OpeningStateObservation): string => record.id;
export const openingStateIdentityKey = (record: OpeningStateObservation): string => JSON.stringify([
  record.floorId,
  record.elementId,
  record.source,
  record.externalId ?? "",
  record.connectionId ?? "",
]);

export function archivedElectricityPrice(record: ElectricityPriceRecord): SourcedElectricityPrice {
  const effectivePriceCentsPerKwh = record.rawPriceCentsPerKwh + record.marginCentsPerKwh;
  return {
    propertyId: record.propertyId,
    startAt: record.startAt,
    endAt: record.endAt,
    rawPriceCentsPerKwh: record.rawPriceCentsPerKwh,
    effectivePriceCentsPerKwh,
    effectivePriceEurPerKwh: effectivePriceCentsPerKwh / 100,
    fetchedAt: record.fetchedAt,
    source: record.source,
  };
}

export function archivedMeasurement(record: MeasurementSampleRecord): MeasurementSample {
  return {
    sensorId: record.sensorId,
    metric: record.metric,
    value: record.value,
    canonicalUnit: record.canonicalUnit,
    timestamp: record.timestamp,
    source: record.source as MeasurementSample["source"],
    quality: record.quality as MeasurementSample["quality"],
  };
}

export function archivedMeasurements(records: MeasurementSampleRecord[], dataMode?: DataMode): MeasurementSample[] {
  if (dataMode !== undefined && records.some((record) => record.dataMode !== dataMode)) {
    throw new Error("Archive read returned measurements without the requested verified data mode");
  }
  return records.map(archivedMeasurement);
}

export function archivedReading(record: LegacyReadingRecord): Reading {
  return {
    sensorId: record.sensorId,
    timestamp: record.timestamp,
    temperature: record.temperature,
    humidity: record.humidity,
    battery: record.battery,
    source: record.source as Reading["source"],
    quality: record.quality as Reading["quality"],
  };
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function archivedOutdoor(record: OutdoorTemperatureRecord): OutdoorTemperatureSample {
  const metadata = objectValue(record.metadata);
  const conditions = objectValue(metadata?.conditions) as OutdoorConditions | null;
  return {
    houseId: record.houseId,
    locationKey: record.locationKey,
    timestamp: record.timestamp,
    temperatureC: record.temperatureC,
    source: record.source as OutdoorTemperatureSample["source"],
    fetchedAt: record.fetchedAt,
    stationId: record.stationId,
    stationName: record.stationName,
    ...(conditions ? { conditions } : {}),
  };
}

export function archivedOpeningState(record: OpeningStateRecord): OpeningStateObservation {
  return {
    id: record.observationId,
    houseId: record.houseId,
    floorId: record.floorId,
    elementId: record.elementId,
    state: record.state,
    ...(record.openFraction === null ? {} : { openFraction: record.openFraction }),
    source: record.source as OpeningStateObservation["source"],
    observedAt: record.observedAt,
    ...(record.validUntil === null ? {} : { validUntil: record.validUntil }),
    ...(record.externalId === null ? {} : { externalId: record.externalId }),
    ...(record.connectionId === null ? {} : { connectionId: record.connectionId }),
  };
}
