import type { AdaptiveHourlyEvidence, AdaptiveMetric } from "@climate-twin/contracts";
import { HOUR_MS, hourStart } from "../forecast/models.js";
import type { ClimateContextGuard } from "./climate-context.js";
import { climateForecastEvidence } from "./climate-forecast-evidence.js";
import { qualifyAdaptiveClimateModel, type ClimateQualificationResult } from "./climate-qualification.js";
import { CausalClimatePredictor, climateBaselines, climateWeatherAtIssue, type AdaptiveOutdoorHour, type ClimateModelPolicy } from "./climate-prediction.js";
import { knownContextGuard } from "./context-window.js";
import { adaptiveQualificationWindow, evidenceByHour, type EvidencePolicy } from "./evidence.js";
import { detectProspectiveDeparture, FROZEN_MODEL_LIFETIME_MS, initialDetectorState } from "./prospective-departure.js";
import type { ResidualEvidence } from "./residual-policy.js";

interface QualifiedReplayInput {
  metric: AdaptiveMetric;
  evidence: readonly AdaptiveHourlyEvidence[];
  outdoor?: readonly AdaptiveOutdoorHour[];
  context?: readonly ClimateContextGuard[];
  policy: EvidencePolicy;
  to: number;
  forecastEvidence?: "legacy" | "bounded";
  frozenWeather?: "forecast-issue";
}

interface ReplayForecast {
  issuedAt: number;
  frozenAt: number | null;
  value: number;
}

interface ReplayPoint {
  hour: number;
  decidedAt: number;
  issuedAt: number | null;
  predicted: number | null;
  observed: number | null;
  guarded: boolean;
  reason: string;
  revision: ReturnType<typeof detectProspectiveDeparture>["revision"];
  opened: boolean;
  scored: boolean;
}

const CAPTURE_OFFSET_MS = 2_000;
type ReplayModel = ClimateModelPolicy | "persistence" | "seasonal";

function scoreReplayHour(input: {
  hour: number;
  now: number;
  target: AdaptiveHourlyEvidence | undefined;
  forecast: ReplayForecast | undefined;
  state: ReturnType<typeof initialDetectorState>;
  history: ResidualEvidence[];
  metric: AdaptiveMetric;
  context: readonly ClimateContextGuard[];
  guardedAt: Map<number, number>;
}): ReplayPoint {
  const { hour, now, forecast, state, history, metric } = input;
  const target = input.target && input.target.availableAt <= now ? input.target : undefined;
  const guard = target ? knownContextGuard(input.context, { hour, knownAt: target.availableAt }) : undefined;
  if (guard) input.guardedAt.set(hour, now);
  const error = forecast && target ? target.value - forecast.value : null;
  const directionBefore = state.departure.direction;
  const decision = detectProspectiveDeparture({
    state, metric, now, history,
    sample: {
      hour, issuedAt: forecast?.issuedAt ?? null, frozenAt: forecast?.frozenAt ?? null, error,
      issue: !forecast ? "missing-prediction" : !target ? "missing-observation" : null,
    },
    ...(guard ? { guard } : {}),
  });
  if (decision.admitted && error !== null) history.push({ time: hour, availableAt: now, error });
  while (history.length && history[0]!.time < hour - 168 * HOUR_MS) history.shift();
  return {
    hour, decidedAt: now, issuedAt: forecast?.issuedAt ?? null, predicted: forecast?.value ?? null,
    observed: target?.value ?? null, guarded: guard !== undefined, reason: decision.reason, revision: decision.revision,
    opened: directionBefore === null && decision.revision?.state === "candidate",
    scored: decision.reason === "calibrated" || decision.reason === "frozen-calibration",
  };
}

function replayStart(input: QualifiedReplayInput): number {
  const qualificationEnd = adaptiveQualificationWindow(input.policy.trustworthyFrom).to;
  if (!Number.isSafeInteger(qualificationEnd) || !Number.isSafeInteger(input.to)
    || input.to % HOUR_MS !== 0 || input.to <= qualificationEnd
    || input.to - qualificationEnd > 90 * 24 * HOUR_MS
    || input.evidence.length + (input.outdoor?.length ?? 0) + (input.context?.length ?? 0) > 50_000) {
    throw new RangeError("Climate replay requires a bounded UTC-hour holdout after qualification");
  }
  return qualificationEnd;
}

function forecastValue(input: QualifiedReplayInput, { model, next, now, frozenAt, target }: {
  model: ReplayModel;
  next: number;
  now: number;
  frozenAt: number | null;
  target: ReturnType<typeof evidenceByHour>;
}): number | null {
  const knownAt = frozenAt ?? now;
  if (typeof model === "string") {
    const anchor = model === "persistence" && frozenAt !== null ? hourStart(frozenAt) + HOUR_MS : next;
    return climateBaselines(target, anchor, knownAt)[model];
  }
  const { baseline: outdoor, sinceFreeze } = climateWeatherAtIssue(input.outdoor ?? [], { cutoff: knownAt, issuedAt: now });
  const predictor = new CausalClimatePredictor({ target, outdoor }, model);
  if (frozenAt === null) return predictor.predict(next, now);
  const weather = input.frozenWeather === "forecast-issue" && model.kind === "thermal-relaxation"
    ? { issuedAt: now, observed: sinceFreeze }
    : undefined;
  return predictor.predictFrozen(next, frozenAt, weather);
}

function replayPoints(input: QualifiedReplayInput, { from, model }: { from: number; model?: ReplayModel }): ReplayPoint[] {
  const context = input.context ?? [];
  const forecasts = new Map<number, ReplayForecast>();
  const history: ResidualEvidence[] = [];
  const guardedAt = new Map<number, number>();
  const state = initialDetectorState();
  const points: ReplayPoint[] = [];
  // Every cycle seals a finished hour before publishing the next forecast.
  // This fixture cadence intentionally leaves the target's last hour unseen at issue time.
  for (let tick = from; tick <= input.to; tick += HOUR_MS) {
    const now = tick + CAPTURE_OFFSET_MS;
    const hour = tick - HOUR_MS;
    const visible = evidenceByHour(input.evidence.filter((point) => point.availableAt <= now), input.policy);
    if (hour >= from) {
      points.push(scoreReplayHour({ hour, now, target: visible.get(hour), forecast: forecasts.get(hour),
        state, history, metric: input.metric, context, guardedAt }));
    }
    const breach = state.departure.frozenAt;
    if (!model || state.expired || (breach !== null && now - breach >= FROZEN_MODEL_LIFETIME_MS)) continue;
    const next = hourStart(now) + HOUR_MS;
    const frozenAt = state.frozen?.issuedAt ?? null;
    const knownAt = frozenAt ?? now;
    const evidence = frozenAt === null ? visible
      : evidenceByHour(input.evidence.filter((point) => point.availableAt <= knownAt), input.policy);
    const target = input.forecastEvidence === "legacy" ? evidence : climateForecastEvidence({ target: evidence, guardedAt, knownAt });
    const value = forecastValue(input, { model, next, now, frozenAt, target });
    if (value !== null && Number.isFinite(value)) forecasts.set(next, { issuedAt: now, frozenAt, value });
  }
  return points;
}

/** Offline sealed-hour replay using the deployed predictor and departure policy. */
export function replayQualifiedClimate(input: QualifiedReplayInput): { qualification: ClimateQualificationResult; points: ReplayPoint[] } {
  const from = replayStart(input);
  const qualification = qualifyAdaptiveClimateModel({
    metric: input.metric, policy: input.policy, evaluatedAt: from,
    evidence: input.evidence.filter((point) => point.time < from && point.availableAt <= from),
    outdoor: (input.outdoor ?? []).filter((point) => point.time < from && point.availableAt <= from),
    contextTransitions: (input.context ?? []).filter((event) => event.occurredAt < from && event.availableAt <= from),
  });
  const model = qualification.state === "technical-pass" ? qualification.candidates[0]?.policy : undefined;
  return { qualification, points: replayPoints(input, { from, ...(model ? { model } : {}) }) };
}

/** Fixed baselines share the same clock, evidence policy and episode detector. */
export function replayFixedShadowClimate(input: QualifiedReplayInput, model: "persistence" | "seasonal") {
  return replayPoints(input, { from: replayStart(input), model });
}
