import type { AdaptiveHourlyEvidence } from "@climate-twin/contracts";
import { HOUR_MS } from "../forecast/models.js";
import type { ClimateContextGuard } from "./climate-context.js";
import { contextGuardWindow } from "./context-window.js";
import { SHADOW_EVALUATION_FROM, SHADOW_EVALUATION_TO } from "./qualified-replay-scenarios.js";
import type { ReferenceDirection } from "./reference-policy.js";

const EVENT_FROM = SHADOW_EVALUATION_FROM + 30 * HOUR_MS;
const EVENT_TO = EVENT_FROM + 48 * HOUR_MS;
const shifted = (hour: number) => hour >= EVENT_FROM && hour < EVENT_FROM + 36 * HOUR_MS;

function member(epochId: string, temperature: (hour: number) => number) {
  return {
    policy: { epochId, dataMode: "live" as const, trustworthyFrom: 0 },
    evidence: Array.from({ length: SHADOW_EVALUATION_TO / HOUR_MS }, (_, index): AdaptiveHourlyEvidence => {
      const time = index * HOUR_MS;
      return {
        time, availableAt: time + HOUR_MS + 2_000, value: temperature(time),
        coverage: 1, source: "observed", quality: "good", epochId, archiveComplete: true,
      };
    }),
  };
}

function scenario({ id, shift = 0, designated = false, earlierOffset = 1, commonShift = 0 }: {
  id: string; shift?: number; designated?: boolean; earlierOffset?: number; commonShift?: number;
}) {
  const ambient = (hour: number) => 20 + Math.sin(hour / HOUR_MS * Math.PI / 12) + (shifted(hour) ? commonShift : 0);
  const target = member("synthetic-target", (hour) => ambient(hour) + (hour < 168 * HOUR_MS ? earlierOffset : 1)
    + (hour >= EVENT_FROM && hour < EVENT_TO ? shift : 0));
  const references = designated ? [member("synthetic-reference", ambient)] : [
    member("synthetic-peer-a", (hour) => ambient(hour) - 0.2),
    member("synthetic-peer-b", (hour) => ambient(hour) + 0.2),
  ];
  const direction: ReferenceDirection | null = shift === 0 ? null : shift > 0 ? "higher" : "lower";
  return {
    id, target, references, to: SHADOW_EVALUATION_TO, context: [] as ClimateContextGuard[],
    event: direction ? { from: EVENT_FROM, to: EVENT_TO, direction } : null,
  };
}

export function referenceReplayScenarios() {
  const departure = scenario({ id: "offset-step-with-peer-disagreement", shift: 1.6 });
  for (const point of departure.references[1]!.evidence.filter(({ time }) =>
    time >= EVENT_FROM + 24 * HOUR_MS && time < EVENT_FROM + 28 * HOUR_MS)) point.value += 3;

  const late = scenario({ id: "peer-backfill-after-timeout" });
  const outage = scenario({ id: "common-outage" });
  for (const point of late.references[0]!.evidence.filter(({ time }) => shifted(time))) point.availableAt += 48 * HOUR_MS;
  for (const member of [outage.target, ...outage.references]) {
    for (const point of member.evidence.filter(({ time }) => shifted(time))) point.archiveComplete = false;
  }

  const opening = scenario({ id: "opening-guard" });
  for (const point of opening.target.evidence.slice(EVENT_FROM / HOUR_MS, EVENT_FROM / HOUR_MS + 2)) point.value -= 4;
  opening.context.push({ occurredAt: EVENT_FROM, availableAt: EVENT_FROM, reason: "opening-state-change",
    until: contextGuardWindow(EVENT_FROM).to, sourceId: "synthetic-opening" });

  const insufficient = scenario({ id: "insufficient-paired-calibration" });
  for (const point of insufficient.references[0]!.evidence.slice(336, 378)) point.coverage = 0.5;
  return [
    scenario({ id: "stable-offset" }),
    scenario({ id: "common-temperature-change", commonShift: 4 }),
    scenario({ id: "settled-offset-after-fit-week", earlierOffset: 0.1 }),
    departure,
    scenario({ id: "lower-offset-designated-reference", shift: -1.6, designated: true }),
    opening, late, outage, insufficient,
  ];
}
