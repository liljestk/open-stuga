import type { AdaptiveHourlyEvidence, AdaptiveMetric } from "@climate-twin/contracts";
import { HOUR_MS } from "../forecast/models.js";
import type { ClimateContextGuard } from "./climate-context.js";
import type { AdaptiveOutdoorHour } from "./climate-prediction.js";
import { contextGuardWindow } from "./context-window.js";

const HOURS_PER_WEEK = 168;
export const SHADOW_EVALUATION_FROM = 5 * HOURS_PER_WEEK * HOUR_MS;
export const SHADOW_EVALUATION_TO = 6 * HOURS_PER_WEEK * HOUR_MS;
const EVENT_HOUR = 5 * HOURS_PER_WEEK + 30;
export const SHADOW_EVIDENCE_POLICY = { epochId: "synthetic-shadow", dataMode: "live", trustworthyFrom: 0 } as const;

interface ReplayScenario {
  id: string;
  metric: AdaptiveMetric;
  evidence: AdaptiveHourlyEvidence[];
  event: { from: number; to: number; direction?: "higher" | "lower" } | null;
  context?: ClimateContextGuard[];
  outdoor?: AdaptiveOutdoorHour[];
}

function weatherFront({ id = "weather-front", start = EVENT_HOUR, outdoorShift = -6, indoorShift = 0 }: {
  id?: string; start?: number; outdoorShift?: number; indoorShift?: number;
} = {}): ReplayScenario {
  const fixture = scenario({ id });
  const indoorEventLength = 16;
  if (indoorShift !== 0) {
    fixture.event = {
      from: (start + 4) * HOUR_MS, to: (start + 4 + indoorEventLength) * HOUR_MS,
      direction: indoorShift > 0 ? "higher" : "lower",
    };
  }
  let indoor = 17;
  fixture.outdoor = fixture.evidence.map((point, hour) => {
    const outdoor = 4 + 9 * Math.sin(hour / 26) + (hour >= start && hour < start + 36 ? outdoorShift : 0);
    indoor = 0.85 * indoor + 0.15 * (outdoor + 12);
    point.value = indoor + (hour >= start + 4 && hour < start + 4 + indoorEventLength ? indoorShift : 0);
    return { time: point.time, availableAt: point.availableAt, value: outdoor };
  });
  return fixture;
}

export function frozenWeatherReplayScenarios(): ReplayScenario[] {
  return [
    weatherFront({ id: "shifted-cold-front", start: EVENT_HOUR + 22, outdoorShift: -7 }),
    weatherFront({ id: "warm-front", start: EVENT_HOUR - 11, outdoorShift: 7 }),
    weatherFront({ id: "cold-room-during-warm-front", start: EVENT_HOUR - 11, outdoorShift: 7, indoorShift: -4 }),
    weatherFront({ id: "cold-room-without-front", start: EVENT_HOUR - 11, outdoorShift: 0, indoorShift: -4 }),
  ];
}

function scenario({ id, metric = "temperature", center = 18, scale = 1, amount = 0, length = 0, event = false }: {
  id: string;
  metric?: AdaptiveMetric;
  center?: number;
  scale?: number;
  amount?: number;
  length?: number;
  event?: boolean;
}): ReplayScenario {
  return {
    id, metric,
    evidence: Array.from({ length: 6 * HOURS_PER_WEEK }, (_, hour) => ({
      time: hour * HOUR_MS, availableAt: (hour + 1) * HOUR_MS + 2_000,
      value: center + scale * (hour / 48 + 4 * Math.sin(hour * Math.PI / 12))
        + (hour >= EVENT_HOUR && hour < EVENT_HOUR + length ? amount : 0),
      coverage: 1, quality: "good", source: "observed", epochId: SHADOW_EVIDENCE_POLICY.epochId, archiveComplete: true,
    })),
    event: event ? { from: EVENT_HOUR * HOUR_MS, to: (EVENT_HOUR + length) * HOUR_MS } : null,
  };
}

export function qualifiedReplayScenarios(): ReplayScenario[] {
  const opening = scenario({ id: "known-opening", amount: -4, length: 2 });
  const heating = scenario({ id: "late-heating-transition", amount: 4, length: 2 });
  for (const [input, reason, lag] of [
    [opening, "opening-state-change", 0], [heating, "heating-setting-change", 4],
  ] as const) {
    const occurredAt = EVENT_HOUR * HOUR_MS;
    input.context = [{ occurredAt, reason, availableAt: occurredAt + lag * HOUR_MS,
      sourceId: "synthetic-context", until: contextGuardWindow(occurredAt).to }];
  }
  const late = scenario({ id: "late-backfill", amount: 5, length: 12 });
  const outage = scenario({ id: "partial-archive", amount: 5, length: 12 });
  for (let hour = EVENT_HOUR; hour < EVENT_HOUR + 12; hour++) {
    late.evidence[hour]!.availableAt += 48 * HOUR_MS;
    outage.evidence[hour]!.archiveComplete = false;
  }
  return [
    scenario({ id: "ordinary-cycle" }),
    scenario({ id: "sustained-temperature", amount: 4, length: 12, event: true }),
    scenario({ id: "sustained-humidity", metric: "humidity", center: 38, scale: 1.25, amount: 14, length: 12, event: true }),
    scenario({ id: "sustained-co2", metric: "co2", center: 570, scale: 30, amount: 420, length: 12, event: true }),
    scenario({ id: "isolated-spike", amount: 4, length: 1 }),
    opening, heating, late, outage, weatherFront(),
  ];
}
