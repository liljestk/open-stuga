import type { AdaptiveHourlyEvidence } from "@climate-twin/contracts";
import { hourStart } from "../forecast/models.js";
import { ADAPTIVE_CAPTURE_HORIZON_MS } from "./closed-hour.js";

export const ADAPTIVE_CLIMATE_FORECAST_VERSION = "adaptive-climate-forecast/v2";

export function climateForecastEvidence(input: {
  target: ReadonlyMap<number, AdaptiveHourlyEvidence>;
  guardedAt: ReadonlyMap<number, number>;
  knownAt: number;
}): Map<number, AdaptiveHourlyEvidence> {
  const { target, guardedAt, knownAt } = input;
  return new Map([...target].filter(([hour, point]) =>
    point.availableAt <= knownAt
    && hour >= hourStart(point.availableAt - ADAPTIVE_CAPTURE_HORIZON_MS)
    && (guardedAt.get(hour) ?? Infinity) > knownAt,
  ));
}
