import { maximum, median } from "@climate-twin/analytics-kernel";
import type { AdaptiveHourlyEvidence } from "@climate-twin/contracts";
import { HOUR_MS } from "../forecast/models.js";
import { changedSensorOffset, SENSOR_OFFSET_MIN_COVERAGE } from "../home-performance/derive-support.js";
import type { ClimateContextGuard } from "./climate-context.js";
import { knownContextGuard } from "./context-window.js";
import { adaptiveQualificationWindow, evidenceByHour, type EvidencePolicy } from "./evidence.js";
import {
  assessReferenceDay, MIN_REFERENCE_SHIFT_C, peersAgree, qualifyReferencePairs, REFERENCE_DAY_HOURS,
  REFERENCE_PAIR_WAIT_MS, referencePairFromEvidence,
  type ReferenceCalibration, type ReferenceDirection, type ReferencePair, type ReferenceQualification, type ReferenceState,
} from "./reference-policy.js";

interface ReplayMember {
  evidence: readonly AdaptiveHourlyEvidence[];
  policy: EvidencePolicy;
}

interface ReferenceReplayInput {
  target: ReplayMember;
  references: readonly ReplayMember[];
  context?: readonly ClimateContextGuard[];
  to: number;
}

type Reason = "paired" | "missing-pair" | "peer-disagreement" | ClimateContextGuard["reason"];

interface ReferenceReplayPoint {
  hour: number;
  decidedAt: number;
  reason: Reason;
  pairedHours: number;
  state: ReferenceState;
  direction: ReferenceDirection | null;
  opened: boolean;
}

interface ReferenceReplayResult {
  qualification: ReferenceQualification;
  fixedOffset: number | null;
  learned: ReferenceReplayPoint[];
  fixed: ReferenceReplayPoint[];
  currentOffsetCheck: ReferenceReplayPoint[];
}

const WEEK_HOURS = 168;
const ARTIFACT_WRITE_OFFSET_MS = 5_000;

function firstSealedHours(member: ReplayMember) {
  const first = new Map<number, AdaptiveHourlyEvidence[]>();
  for (const point of member.evidence) {
    if (!Number.isFinite(point.availableAt)) continue;
    const previous = first.get(point.time);
    if (!previous || point.availableAt < previous[0]!.availableAt) first.set(point.time, [point]);
    else if (point.availableAt === previous[0]!.availableAt) previous.push(point);
  }
  return evidenceByHour([...first.values()].flat(), member.policy);
}

function assessHoldout(input: {
  from: number;
  to: number;
  pairFor: (hour: number, knownAt: number) => ReferencePair | null;
  context: readonly ClimateContextGuard[];
  calibration: ReferenceCalibration;
}): ReferenceReplayPoint[] {
  const { from, to, pairFor, context, calibration } = input;
  const points: ReferenceReplayPoint[] = [];
  let recent: ReferencePair[] = [];
  let decidedAt = from;
  let active: ReferenceDirection | null = null;
  for (let hour = from; hour < to; hour += HOUR_MS) {
    const deadline = hour + HOUR_MS + REFERENCE_PAIR_WAIT_MS;
    const pair = pairFor(hour, deadline);
    decidedAt = Math.max(decidedAt, pair?.availableAt ?? deadline);
    const guard = pair ? knownContextGuard(context, { hour, knownAt: pair.availableAt }) : undefined;
    const agrees = pair && peersAgree(pair, calibration.peerSpreadLimit);
    recent = recent.filter((point) => point.hour > hour - REFERENCE_DAY_HOURS * HOUR_MS);
    if (pair && agrees && !guard) recent.push(pair);
    const { direction, state } = assessReferenceDay({ hour, pairs: recent, calibration, active });
    const reason = guard?.reason ?? (!pair ? "missing-pair" : !agrees ? "peer-disagreement" : "paired");
    points.push({ hour, decidedAt, pairedHours: recent.length, reason, state, direction, opened: !active && state === "candidate" });
    active = state === "candidate" || state === "stale" ? direction : null;
  }
  return points;
}

function currentOffsetCheck(points: ReferenceReplayPoint[], series: ReadonlyMap<number, AdaptiveHourlyEvidence>[]): ReferenceReplayPoint[] {
  const comparisonHours = 2 * REFERENCE_DAY_HOURS;
  const [target, ...peers] = series;
  let present: number[] = [];
  let active: ReferenceDirection | null = null;
  const samples = (member: ReadonlyMap<number, AdaptiveHourlyEvidence>) => present.map((hour) => ({
    timestamp: new Date(hour).toISOString(), value: member.get(hour)!.value,
  }));
  return points.map((point) => {
    present = present.filter((hour) => hour > point.hour - comparisonHours * HOUR_MS);
    const paired = point.reason === "paired";
    if (paired) present.push(point.hour);
    const output = { ...point, pairedHours: present.length };
    if (!paired || present.length / comparisonHours < SENSOR_OFFSET_MIN_COVERAGE) {
      return { ...output, state: active ? "stale" : "collecting", direction: active, opened: false };
    }
    const change = changedSensorOffset({
      target: samples(target!), peers: peers.flatMap(samples),
      midpoint: point.hour - (REFERENCE_DAY_HOURS - 1) * HOUR_MS, metric: "temperature",
    });
    const direction = change === null ? null : change > 0 ? "higher" : "lower";
    const state = direction ? "candidate" : active ? "resolved" : "normal";
    const opened = direction !== null && active !== direction;
    const episodeDirection = direction ?? active;
    active = direction;
    return { ...output, direction: episodeDirection, state, opened };
  });
}

export function replayTemperatureReferences(input: ReferenceReplayInput): ReferenceReplayResult {
  const { target, references, context = [], to } = input;
  const members = [target, ...references];
  const trustworthyFrom = maximum(members.map(({ policy }) => policy.trustworthyFrom)) ?? NaN;
  const { from, to: cutoff } = adaptiveQualificationWindow(trustworthyFrom);
  const start = Math.ceil((cutoff + ARTIFACT_WRITE_OFFSET_MS) / HOUR_MS) * HOUR_MS;
  if (references.length < 1 || references.length > 8 || !Number.isSafeInteger(start) || !Number.isSafeInteger(to)
    || to % HOUR_MS !== 0 || to <= start || to - start > 90 * 24 * HOUR_MS
    || members.some(({ policy }) => policy.dataMode !== target.policy.dataMode)
    || members.reduce((count, member) => count + member.evidence.length, context.length) > 50_000) {
    throw new RangeError("Reference replay requires bounded sealed UTC-hour evidence in one data mode");
  }
  const series = members.map(firstSealedHours);
  const pairFor = (hour: number, knownAt: number) => referencePairFromEvidence(series.map((member) => member.get(hour)), hour, knownAt);
  const pairs: ReferencePair[] = [];
  for (let hour = from; hour < cutoff; hour += HOUR_MS) {
    const pair = pairFor(hour, Math.min(cutoff, hour + HOUR_MS + REFERENCE_PAIR_WAIT_MS));
    if (pair && !knownContextGuard(context, { hour, knownAt: pair.availableAt })) pairs.push(pair);
  }
  const qualification = qualifyReferencePairs(pairs, from);
  const calibration = qualification.calibration;
  if (!calibration) return { qualification, fixedOffset: null, learned: [], fixed: [], currentOffsetCheck: [] };

  // Freeze the fixed offset using the first week. Share the qualification and
  // peer gate so event differences reflect the offset and threshold policies.
  const fitEnd = from + WEEK_HOURS * HOUR_MS;
  const fixedOffset = median(pairs.filter((pair) => pair.hour < fitEnd && pair.availableAt <= fitEnd).map(({ offset }) => offset))!;
  const holdout = { from: start, to, pairFor, context };
  const learned = assessHoldout({ ...holdout, calibration });
  return {
    qualification, fixedOffset, learned,
    fixed: assessHoldout({ ...holdout, calibration: { ...calibration, offset: fixedOffset, threshold: MIN_REFERENCE_SHIFT_C } }),
    currentOffsetCheck: currentOffsetCheck(learned, series),
  };
}
