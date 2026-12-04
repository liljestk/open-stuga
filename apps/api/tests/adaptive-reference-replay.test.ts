import { describe, expect, it } from "vitest";
import { HOUR_MS } from "../src/analytics/forecast/models.js";
import { SHADOW_EVALUATION_FROM } from "../src/analytics/adaptive-monitoring/qualified-replay-scenarios.js";
import { replayTemperatureReferences } from "../src/analytics/adaptive-monitoring/reference-replay.js";
import { referenceReplayScenarios } from "../src/analytics/adaptive-monitoring/reference-replay-scenarios.js";

const fixtures = referenceReplayScenarios();

describe("Adaptive Home temperature reference replay", () => {
  it.each(["offset-step-with-peer-disagreement", "lower-offset-designated-reference"])(
    "detects and resolves the held-out offset change in %s", (id) => {
      const fixture = fixtures.find((item) => item.id === id)!;
      const replay = replayTemperatureReferences(fixture);
      for (const points of [replay.learned, replay.fixed]) {
        const opened = points.filter((point) => point.opened);
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatchObject({ hour: fixture.event!.from + 11 * HOUR_MS, direction: fixture.event!.direction });
        expect(points.filter((point) => point.state === "resolved")).toHaveLength(1);
      }
      const disagreement = replay.learned.filter((point) => point.reason === "peer-disagreement");
      expect(disagreement).toHaveLength(id === "offset-step-with-peer-disagreement" ? 4 : 0);
      expect(disagreement.every((point) => point.state === "stale")).toBe(true);
      const current = replay.currentOffsetCheck.filter((point) => point.opened);
      expect(current).toHaveLength(2);
      expect(current[0]!.direction).toBe(fixture.event!.direction);
      expect(current[0]!.hour).toBeGreaterThan(replay.learned.find((point) => point.opened)!.hour);
      expect(current[1]!.hour).toBeGreaterThanOrEqual(fixture.event!.to);
    },
  );

  it("withholds unqualified groups and compares both policies on the same admitted hours", () => {
    for (const fixture of fixtures) {
      const { fixed, learned, qualification } = replayTemperatureReferences(fixture);
      expect(learned.map(({ hour, reason, pairedHours }) => [hour, reason, pairedHours]))
        .toEqual(fixed.map(({ hour, reason, pairedHours }) => [hour, reason, pairedHours]));
      if (fixture.id === "insufficient-paired-calibration") {
        expect(qualification).toEqual({ usableHours: [167, 167, 125, 167], calibration: null });
        expect(learned).toEqual([]);
      } else if (!fixture.event) {
        expect(learned.some(({ opened }) => opened)).toBe(false);
      }
    }
  });

  it("does not let late corrections or late context rewrite an earlier paired decision", () => {
    const fixture = structuredClone(fixtures.find(({ id }) => id === "opening-guard")!);
    const first = SHADOW_EVALUATION_FROM + 30 * HOUR_MS;
    fixture.context[0]!.availableAt = first + 5 * HOUR_MS;
    const replay = replayTemperatureReferences(fixture);
    expect(replay.learned.find(({ hour }) => hour === first)).toMatchObject({ reason: "paired" });
    const point = fixture.references[0]!.evidence.find(({ time }) => time === first)!;
    fixture.references[0]!.evidence.unshift({ ...point, value: point.value + 4, availableAt: point.availableAt + 60_000 });
    expect(replayTemperatureReferences(fixture)).toEqual(replay);
  });

  it("marks a late sealed peer as missing after the pair deadline without jumping the assessment clock", () => {
    const fixture = fixtures.find(({ id }) => id === "peer-backfill-after-timeout")!;
    const { learned } = replayTemperatureReferences(fixture);
    const missing = learned.filter(({ reason }) => reason === "missing-pair");
    expect(missing).toHaveLength(36);
    expect(missing[0]).toMatchObject({ decidedAt: missing[0]!.hour + 3 * HOUR_MS, state: "collecting" });
    expect(learned.every((point, index) => index === 0 || point.decidedAt >= learned[index - 1]!.decidedAt)).toBe(true);
  });
});
