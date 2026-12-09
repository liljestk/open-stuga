import type { AggregationSemantic, AnalyticsAggregation, AnalyticsPoint, AnalyticsSeries, MeasurementDefinition, MeasurementKind } from "./measurement-analytics.js";
import type { HomeElectricityPricePoint, PropertyElectricityPricePoint } from "./property-inventory.js";

const analyticsAggregations: Record<MeasurementKind, readonly AnalyticsAggregation[]> = {
  gauge: ["mean", "min", "max", "last"],
  rate: ["mean", "time_weighted_mean", "min", "max", "last"],
  increment: ["sum", "min", "max", "last"],
  cumulative_counter: ["delta", "min", "max", "last"],
  binary_state: ["mean", "last"],
  categorical_state: ["last"],
};

export function analyticsDefinitionSemantics(definition: MeasurementDefinition): {
  kind: MeasurementKind;
  aggregation: AggregationSemantic;
} {
  if (definition.kind && definition.defaultAggregation) {
    return { kind: definition.kind, aggregation: definition.defaultAggregation };
  }
  if (definition.id === "energy") return { kind: "cumulative_counter", aggregation: "delta" };
  if (definition.id === "power") return { kind: "rate", aggregation: "time_weighted_mean" };
  return { kind: "gauge", aggregation: "mean" };
}

export function allowedAnalyticsAggregations(definition: MeasurementDefinition): readonly AnalyticsAggregation[] {
  return analyticsAggregations[analyticsDefinitionSemantics(definition).kind];
}

/** Keep registry defaults together and use the last reading for a definition whose default is unsupported by interactive analytics. */
export function analyticsExportGroups(
  definitions: readonly MeasurementDefinition[],
  requested: AnalyticsAggregation,
): Array<{ aggregation: AnalyticsAggregation; measurementIds: string[] }> {
  const groups = new Map<AnalyticsAggregation, string[]>();
  for (const definition of definitions) {
    const { aggregation: preferred } = analyticsDefinitionSemantics(definition);
    const unsupportedDefault = !allowedAnalyticsAggregations(definition).some((candidate) => candidate === preferred);
    const aggregation = requested === "default" && unsupportedDefault ? "last" : requested;
    const ids = groups.get(aggregation) ?? [];
    ids.push(definition.id);
    groups.set(aggregation, ids);
  }
  return [...groups].map(([aggregation, measurementIds]) => ({ aggregation, measurementIds }));
}

/** Meter usage is assigned to the time between observations, including across bucket boundaries. */
export function exportMeasurementValue(series: Pick<AnalyticsSeries, "measurementId" | "aggregation">, point: AnalyticsPoint): number | null {
  return series.measurementId === "energy" && series.aggregation === "delta"
    ? point.consumptionKwh ?? null
    : point.value;
}

export function analyticsExportBucketMs(resolution: string): number | null {
  if (resolution === "1h") return 3_600_000;
  if (resolution === "1d") return 86_400_000;
  const minutes = Number(/^(\d{1,4})m$/u.exec(resolution)?.[1]);
  return Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= 1_440 ? minutes * 60_000 : null;
}

export const ELECTRICITY_EXPORT_RATES = ["spot_price", "spot_margin", "effective_price"] as const;

export function electricityExportRates(point: HomeElectricityPricePoint | PropertyElectricityPricePoint) {
  const rates: Record<typeof ELECTRICITY_EXPORT_RATES[number], number | null> = {
    spot_price: "rawPriceCentsPerKwh" in point ? point.rawPriceCentsPerKwh / 100 : null,
    spot_margin: "spotMarginCentsPerKwh" in point && point.spotMarginCentsPerKwh != null
      ? point.spotMarginCentsPerKwh / 100
      : null,
    effective_price: point.effectivePriceEurPerKwh,
  };
  return rates;
}
