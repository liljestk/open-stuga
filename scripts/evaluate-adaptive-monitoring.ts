import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ADAPTIVE_MONITORING_VERSION, type AdaptiveAbstentionReason } from "@climate-twin/contracts";
import { replayAdaptiveBaseline } from "../apps/api/src/analytics/adaptive-monitoring/replay.js";
import { adaptiveEvaluationScenarios } from "../apps/api/src/analytics/adaptive-monitoring/scenarios.js";
import { ADAPTIVE_CLIMATE_QUALIFICATION_VERSION, qualifyAdaptiveClimateModel } from "../apps/api/src/analytics/adaptive-monitoring/climate-qualification.js";
import { HOUR_MS } from "../apps/api/src/analytics/forecast/models.js";
import { ADAPTIVE_CLIMATE_FORECAST_VERSION } from "../apps/api/src/analytics/adaptive-monitoring/climate-forecast-evidence.js";
import { replayFixedShadowClimate, replayQualifiedClimate } from "../apps/api/src/analytics/adaptive-monitoring/qualified-replay.js";
import {
  frozenWeatherReplayScenarios, qualifiedReplayScenarios, SHADOW_EVALUATION_FROM, SHADOW_EVALUATION_TO, SHADOW_EVIDENCE_POLICY,
} from "../apps/api/src/analytics/adaptive-monitoring/qualified-replay-scenarios.js";
import { REFERENCE_COMPARISON_VERSION } from "../apps/api/src/analytics/adaptive-monitoring/reference-policy.js";
import { replayTemperatureReferences } from "../apps/api/src/analytics/adaptive-monitoring/reference-replay.js";
import { referenceReplayScenarios } from "../apps/api/src/analytics/adaptive-monitoring/reference-replay-scenarios.js";

const args = process.argv.slice(2);
const qualifyClimate = args[0] === "--climate-qualification";
const shadowReplay = args[0] === "--shadow-replay";
const referenceReplay = args[0] === "--reference-replay";
if (qualifyClimate || shadowReplay || referenceReplay) args.shift();
if (args.length && (args.length !== 2 || args[0] !== "--output" || !args[1])) {
  throw new Error("Usage: npm run evaluate:adaptive -- [--climate-qualification | --shadow-replay | --reference-replay] [--output PATH]");
}
const scenarios = adaptiveEvaluationScenarios();
const results = (qualifyClimate || shadowReplay || referenceReplay ? [] : scenarios).flatMap((scenario) => (["persistence", "same-hour-yesterday"] as const).map((baseline) => {
  const replay = replayAdaptiveBaseline({
    evidence: scenario.evidence,
    policy: { epochId: "synthetic-epoch", dataMode: "live", trustworthyFrom: 0 },
    metric: scenario.metric, baseline, from: 0, to: scenario.evidence.length * HOUR_MS,
    ...(scenario.contextTransitions ? { contextTransitions: scenario.contextTransitions } : {}),
  });
  const opened = replay.points.filter((point, index) => point.episode === "candidate"
    && replay.points[index - 1]?.episode !== "candidate" && replay.points[index - 1]?.episode !== "stale");
  const event = scenario.expectedEvent;
  const firstDetection = event && opened.find((point) => point.time >= event.from && point.time < event.to);
  const abstentionsByReason: Partial<Record<AdaptiveAbstentionReason, number>> = {};
  for (const point of replay.points) {
    if (point.reason) abstentionsByReason[point.reason] = (abstentionsByReason[point.reason] ?? 0) + 1;
  }
  return {
    scenario: scenario.id, baseline, metric: scenario.metric,
    scoredHours: replay.scoredHours, abstainedHours: replay.abstainedHours, abstentionsByReason,
    candidateEpisodes: replay.candidateEpisodes,
    syntheticEventCount: event ? 1 : 0, detectedSyntheticEvents: firstDetection ? 1 : 0,
    unmatchedEpisodes: opened.filter((point) => !event || point.time < event.from || point.time >= event.to).length,
    // A target can only be scored after its UTC hour closes.
    firstDetectionDelayHours: event && firstDetection ? (firstDetection.time + HOUR_MS - event.from) / HOUR_MS : null,
  };
}));

const baselineReceipt = {
  algorithmVersion: ADAPTIVE_MONITORING_VERSION,
  fixtureVersion: "adaptive-scenarios/v2",
  datasetDigest: createHash("sha256").update(JSON.stringify(scenarios)).digest("hex"),
  purpose: "synthetic-software-baseline",
  advisoryEligible: false,
  limitations: ["No appliance evidence, human reviews, learned-model qualification or prospective accuracy claim.",
    "Fixed baselines only; event labels refer solely to the predefined synthetic changes."],
  results,
};

function climateReceipt() {
  const drift = {
    ...scenarios[0]!,
    id: "gradual-trend",
    evidence: scenarios[0]!.evidence.map((point, index) => ({
      ...point, value: point.value + index / 48, availableAt: point.availableAt + 2_000,
    })),
  };
  const fixtures = [...scenarios, drift];
  return {
    algorithmVersion: ADAPTIVE_CLIMATE_QUALIFICATION_VERSION,
    fixtureVersion: "adaptive-climate-scenarios/v1",
    datasetDigest: createHash("sha256").update(JSON.stringify(fixtures)).digest("hex"),
    purpose: "synthetic-climate-technical-screen",
    advisoryEligible: false,
    limitations: ["Synthetic point forecasts and reference ranges only. Event utility and prospective rollout require independent evidence."],
    results: fixtures.map((scenario) => ({
      scenario: scenario.id,
      metric: scenario.metric,
      ...qualifyAdaptiveClimateModel({
        evidence: scenario.evidence, metric: scenario.metric, evaluatedAt: scenario.evidence.length * HOUR_MS,
        policy: { epochId: "synthetic-epoch", dataMode: "live", trustworthyFrom: 0 },
        ...(scenario.contextTransitions ? {
          contextTransitions: scenario.contextTransitions.map((occurredAt) => ({ occurredAt, availableAt: occurredAt })),
        } : {}),
      }),
    })),
  };
}

function shadowMetrics(
  series: ReturnType<typeof replayFixedShadowClimate>,
  event: ReturnType<typeof qualifiedReplayScenarios>[number]["event"],
) {
  const points = series.filter((point) => point.hour >= SHADOW_EVALUATION_FROM);
  const eligible = points.filter((point) => point.observed !== null && !point.guarded);
  const opened = points.filter((point) => point.opened);
  const eventHours = event ? points.filter((point) => point.hour >= event.from && point.hour < event.to) : [];
  const detection = eventHours.find((point) => point.opened && (!event?.direction || point.revision?.direction === event.direction));
  const priorEpisode = event && series.findLast((point) => point.hour < event.from && point.revision)?.revision;
  const activeAtEventStart = priorEpisode?.state === "candidate" || priorEpisode?.state === "stale" ? priorEpisode.direction : null;
  const abstentionsByReason: Record<string, number> = {};
  for (const point of points.filter((point) => !point.scored)) {
    abstentionsByReason[point.reason] = (abstentionsByReason[point.reason] ?? 0) + 1;
  }
  const scoredHours = points.filter((point) => point.scored).length;
  return {
    eligibleHours: eligible.length, scoredHours, abstainedHours: points.length - scoredHours, abstentionsByReason,
    candidateEpisodes: opened.length, unmatchedEpisodes: opened.length - Number(detection !== undefined),
    eventExpected: event !== null, eventDetected: Boolean(detection),
    activeAtEventStart,
    eventAbstained: event !== null && !eventHours.some((point) => point.scored),
    wallClockDelayHours: detection && event ? (detection.decidedAt - event.from) / HOUR_MS : null,
    usableDelayHours: detection ? eventHours.filter((point) => point.hour <= detection.hour && point.scored).length : null,
  };
}

function shadowReceipt() {
  const fixtures = qualifiedReplayScenarios();
  const weatherFixtures = frozenWeatherReplayScenarios();
  return {
    purpose: "synthetic-qualified-shadow-replay",
    advisoryEligible: false,
    algorithmVersion: ADAPTIVE_MONITORING_VERSION,
    qualificationVersion: ADAPTIVE_CLIMATE_QUALIFICATION_VERSION,
    forecastEvidenceVersion: ADAPTIVE_CLIMATE_FORECAST_VERSION,
    fixtureVersion: "adaptive-shadow-scenarios/v1",
    datasetDigest: createHash("sha256").update(JSON.stringify(fixtures)).digest("hex"),
    frozenWeatherFixtureVersion: "adaptive-frozen-weather-scenarios/v1",
    frozenWeatherCandidateVersion: "adaptive-frozen-weather-driver/v1",
    frozenWeatherDatasetDigest: createHash("sha256").update(JSON.stringify(weatherFixtures)).digest("hex"),
    limitations: [
      "Fixed synthetic capture cadence. Fixture events and false episodes do not estimate accuracy in Homes.",
      "The original fixture has already informed the input policy. This comparison is a regression check.",
      "The optional post-freeze weather driver is an offline candidate. Live forecasts continue to use the original cutoff.",
    ],
    results: fixtures.map((fixture) => {
      const input = { ...fixture, policy: SHADOW_EVIDENCE_POLICY, to: SHADOW_EVALUATION_TO };
      const replay = replayQualifiedClimate(input);
      return {
        scenario: fixture.id, metric: fixture.metric,
        qualification: replay.qualification.state,
        qualificationReason: replay.qualification.reason,
        selectedModel: replay.qualification.candidates[0]?.policy.kind ?? null,
        qualified: shadowMetrics(replay.points, fixture.event),
        legacyQualified: shadowMetrics(replayQualifiedClimate({ ...input, forecastEvidence: "legacy" }).points, fixture.event),
        fixed: {
          persistence: shadowMetrics(replayFixedShadowClimate(input, "persistence"), fixture.event),
          seasonal: shadowMetrics(replayFixedShadowClimate(input, "seasonal"), fixture.event),
        },
      };
    }),
    frozenWeatherComparison: [...fixtures.filter(({ outdoor }) => outdoor), ...weatherFixtures].map((fixture) => {
      const input = { ...fixture, policy: SHADOW_EVIDENCE_POLICY, to: SHADOW_EVALUATION_TO };
      const current = replayQualifiedClimate(input);
      return {
        scenario: fixture.id,
        selectedModel: current.qualification.candidates[0]?.policy.kind ?? null,
        originalCutoff: shadowMetrics(current.points, fixture.event),
        forecastIssue: shadowMetrics(replayQualifiedClimate({ ...input, frozenWeather: "forecast-issue" }).points, fixture.event),
      };
    }),
  };
}

function referenceMetrics(
  series: ReturnType<typeof replayTemperatureReferences>["learned"],
  event: ReturnType<typeof referenceReplayScenarios>[number]["event"],
) {
  const points = series.filter((point) => point.hour >= SHADOW_EVALUATION_FROM);
  const carriedIn = series.find((point) => point.hour === SHADOW_EVALUATION_FROM - HOUR_MS);
  const opened = points.filter((point) => point.opened);
  const detection = event && opened.find((point) => point.hour >= event.from && point.hour < event.to
    && point.direction === event.direction);
  const scored = points.filter((point) => point.state !== "collecting" && point.state !== "stale");
  const eligibleHours = (SHADOW_EVALUATION_TO - SHADOW_EVALUATION_FROM) / HOUR_MS;
  const abstainedHoursByReason: Record<string, number> = points.length ? {} : { unqualified: eligibleHours };
  for (const { reason, state } of points) {
    if (state !== "collecting" && state !== "stale") continue;
    const abstention = reason === "paired" ? "insufficient-recent-pairs" : reason;
    abstainedHoursByReason[abstention] = (abstainedHoursByReason[abstention] ?? 0) + 1;
  }
  return {
    eligibleHours,
    pairedHours: points.filter(({ reason }) => reason === "paired").length,
    scoredHours: scored.length,
    abstainedHoursByReason,
    staleHours: points.filter(({ state }) => state === "stale").length,
    candidateEpisodes: opened.length,
    activeAtStart: carriedIn?.state === "candidate" || carriedIn?.state === "stale",
    unmatchedEpisodes: opened.length - Number(Boolean(detection)),
    resolvedEpisodes: points.filter(({ state }) => state === "resolved").length,
    eventExpected: event !== null,
    eventDetected: Boolean(detection),
    wallClockDelayHours: detection && event ? (detection.decidedAt - event.from) / HOUR_MS : null,
    usableDelayHours: detection && event ? scored.filter((point) => point.hour >= event.from && point.hour <= detection.hour).length : null,
  };
}

function referenceReceipt() {
  const fixtures = referenceReplayScenarios();
  return {
    purpose: "synthetic-temperature-reference-replay",
    advisoryEligible: false,
    algorithmVersion: REFERENCE_COMPARISON_VERSION,
    fixtureVersion: "adaptive-reference-scenarios/v1",
    datasetDigest: createHash("sha256").update(JSON.stringify(fixtures)).digest("hex"),
    limitations: [
      "Synthetic clock, sealed temperatures and context. Event labels describe offset changes, with no attribution to a faulty sensor.",
      "All comparisons share the qualification and peer agreement gates. The fixed offset is the first-week median with a 0.7 C threshold.",
      "The current Home Performance offset check runs on rolling 48-hour windows of the same admitted pairs. A new or reversed flag counts as an episode.",
    ],
    results: fixtures.map((fixture) => {
      const replay = replayTemperatureReferences(fixture);
      return {
        scenario: fixture.id, peers: fixture.references.length, qualification: replay.qualification, fixedOffset: replay.fixedOffset,
        learned: referenceMetrics(replay.learned, fixture.event),
        fixed: referenceMetrics(replay.fixed, fixture.event),
        currentOffsetCheck: referenceMetrics(replay.currentOffsetCheck, fixture.event),
      };
    }),
  };
}

const receipt = referenceReplay ? referenceReceipt() : shadowReplay ? shadowReceipt() : qualifyClimate ? climateReceipt() : baselineReceipt;
const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
if (args[1]) writeFileSync(resolve(args[1]), serialized, { flag: "wx" });
process.stdout.write(serialized);
