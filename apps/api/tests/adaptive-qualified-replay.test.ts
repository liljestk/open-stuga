import { describe, expect, it } from "vitest";
import { replayFixedShadowClimate, replayQualifiedClimate } from "../src/analytics/adaptive-monitoring/qualified-replay.js";
import {
  frozenWeatherReplayScenarios, qualifiedReplayScenarios, SHADOW_EVALUATION_FROM, SHADOW_EVALUATION_TO, SHADOW_EVIDENCE_POLICY,
} from "../src/analytics/adaptive-monitoring/qualified-replay-scenarios.js";
import { HOUR_MS } from "../src/analytics/forecast/models.js";

const scenarios = qualifiedReplayScenarios();

function inputFor(id: string) {
  const fixture = scenarios.find((item) => item.id === id);
  if (!fixture) throw new Error(`No replay fixture for ${id}`);
  return { ...fixture, policy: SHADOW_EVIDENCE_POLICY, to: SHADOW_EVALUATION_TO };
}

describe("qualified Adaptive Home shadow replay", () => {
  it("freezes qualification and cannot let later corrections rewrite prior decisions", () => {
    const input = inputFor("weather-front");
    const future = SHADOW_EVALUATION_FROM + 16 * HOUR_MS;
    const previous = input.evidence.find((point) => point.time === future - 8 * HOUR_MS)!;
    const previousWeather = input.outdoor!.find((point) => point.time === previous.time)!;
    const result = replayQualifiedClimate(input);
    const corrected = replayQualifiedClimate({
      ...input,
      evidence: [...input.evidence.map((point) => point.time >= future ? { ...point, value: 999 } : point),
        { ...previous, value: 999, availableAt: future }],
      outdoor: [...input.outdoor!, { ...previousWeather, value: 999, availableAt: future }],
    });
    expect(result.qualification).toMatchObject({ state: "technical-pass", advisoryEligible: false });
    expect(result.qualification.candidates[0]?.policy.kind).toBe("thermal-relaxation");
    expect(corrected.qualification).toEqual(result.qualification);
    expect(corrected.points.filter((point) => point.decidedAt < future))
      .toEqual(result.points.filter((point) => point.decidedAt < future));
    expect(result.points.every((point) => point.issuedAt === null || point.issuedAt < point.hour)).toBe(true);
    expect(result.points[0]).toMatchObject({ issuedAt: null, reason: "missing-prediction" });
  });

  it.each(["temperature", "humidity", "co2"] as const)("opens a sustained %s episode during the scored event", (metric) => {
    const input = inputFor(`sustained-${metric}`);
    const { points } = replayQualifiedClimate(input);
    const { from, to } = input.event!;
    const detection = points.find((point) => point.opened && point.hour >= from && point.hour < to);
    expect(detection?.hour).toBe(from + HOUR_MS);
    expect(detection?.decidedAt).toBe(from + 2 * HOUR_MS + 2_000);
  });

  it("shares the capture clock and guards for learned and fixed forecasts", () => {
    const opening = inputFor("known-opening");
    const late = inputFor("late-heating-transition");
    const learned = replayQualifiedClimate(opening).points;
    const coversGuard = (points: typeof learned) => points.filter((point) => point.reason === "context-guard").map(({ hour }) => hour);
    const event = opening.context![0]!;
    expect(coversGuard(learned)).toEqual([event.occurredAt, event.occurredAt + HOUR_MS]);
    for (const model of ["persistence", "seasonal"] as const) {
      expect(coversGuard(replayFixedShadowClimate(opening, model))).toEqual(coversGuard(learned));
    }
    expect(coversGuard(replayQualifiedClimate(late).points)).toEqual([]);
  });

  it.each(["known-opening", "late-backfill"])("keeps contaminated input out of later predictions in the %s scenario", (id) => {
    const input = inputFor(id);
    const bounded = replayQualifiedClimate(input);
    const legacy = replayQualifiedClimate({ ...input, forecastEvidence: "legacy" });
    expect(bounded.qualification).toEqual(legacy.qualification);
    const contaminated = input.evidence.find(({ time }) => time === SHADOW_EVALUATION_FROM + 30 * HOUR_MS)!;
    expect(bounded.points.filter(({ issuedAt }) => issuedAt !== null && issuedAt < contaminated.availableAt))
      .toEqual(legacy.points.filter(({ issuedAt }) => issuedAt !== null && issuedAt < contaminated.availableAt));
    expect(bounded.points.filter(({ opened }) => opened)).toHaveLength(0);
    expect(legacy.points.filter(({ opened }) => opened)).toHaveLength(1);
  });

  it("exposes the weather experiment's different result on new holdout cases", () => {
    const original = inputFor("weather-front");
    const comparison = [original, ...frozenWeatherReplayScenarios().map((fixture) => ({
      ...fixture, policy: SHADOW_EVIDENCE_POLICY, to: SHADOW_EVALUATION_TO,
    }))].map((input) => {
      const control = replayQualifiedClimate(input);
      const experiment = replayQualifiedClimate({ ...input, frozenWeather: "forecast-issue" });
      expect(experiment.qualification).toEqual(control.qualification);
      const opened = (points: typeof control.points) => points.filter((point) => point.hour >= SHADOW_EVALUATION_FROM && point.opened);
      if (input.event && input.id === "cold-room-during-warm-front") {
        const event = input.event;
        expect(opened(experiment.points).some(({ hour }) => hour >= event.from && hour < event.to)).toBe(false);
        expect(experiment.points.findLast(({ revision, hour }) => hour < event.from && revision)?.revision)
          .toEqual({ state: "candidate", direction: "higher" });
      }
      if (input.event && input.id === "cold-room-without-front") {
        for (const { points } of [control, experiment]) {
          expect(opened(points)).toMatchObject([{ hour: input.event.from + HOUR_MS, revision: { direction: "lower" } }]);
        }
      }
      return [opened(control.points).length, opened(experiment.points).length];
    });
    expect(comparison).toEqual([[1, 0], [1, 2], [1, 2], [1, 2], [1, 1]]);
  });
});
