import type {
  HvacExclusionSummary,
  MeasurementSample,
} from "@climate-twin/contracts";
import type { ClimateDatabase } from "../db.js";
import { compareCodeUnits } from "../text-order.js";

const MINUTE_MS = 60_000;
export const MAX_HEAT_PUMP_STATE_GAP_MS = 5 * MINUTE_MS;
const MAX_STATE_GAP_MS = MAX_HEAT_PUMP_STATE_GAP_MS;
const PADDING_BEFORE_MS = 5 * MINUTE_MS;
const PADDING_AFTER_MS = 30 * MINUTE_MS;
/** No integration polls a heat pump faster than this; it bounds a read by the window length. */
const FASTEST_POLL_MS = 5_000;

type EvidenceClass = "off" | "confirmed-active" | "possible-active" | "unknown";
type HeatPumpCoverage = "window" | "model";
type ClassifiedInterval = PassiveInterval & { classification: EvidenceClass };

const COVERAGE_MINIMUMS = {
  window: { minimumClassifiedPercent: 90, minimumUsablePercent: 50 },
  // The comparison models check the actual duration of paired observations.
  model: { minimumClassifiedPercent: 0, minimumUsablePercent: 0 },
} as const;

interface EvidenceRow {
  connection_id: string;
  observed_at: string;
  available: number | null;
  power: number | null;
  compressor_frequency_hz: number | null;
}

export interface HeatPumpEvidencePoint {
  connectionId: string;
  time: number;
  classification: EvidenceClass;
  /**
   * Last report of a run of identical reports, each within the state gap of
   * the previous one. A run reaches exactly as far as its reports would.
   */
  untilTime?: number;
}

export interface PassiveInterval {
  fromMs: number;
  toMs: number;
}

export interface HeatPumpExclusionWindow {
  fromMs: number;
  toMs: number;
  passiveIntervals: PassiveInterval[];
  summary: HvacExclusionSummary;
}

export interface ConfiguredHeatPumpConnection {
  id: string;
  houseId: string;
}

export function configuredHeatPumpConnectionIds(
  connections: readonly ConfiguredHeatPumpConnection[] | undefined,
  houseId: string,
): string[] {
  return [...new Set((connections ?? [])
    .filter((connection) => connection.houseId === houseId)
    .map((connection) => connection.id))]
    .sort(compareCodeUnits);
}

export function heatPumpEvidenceInfluenceRange(observedAt: string): { from: string; to: string } {
  const observedAtMs = finiteTime(observedAt, "observedAt");
  return {
    from: new Date(observedAtMs - PADDING_BEFORE_MS).toISOString(),
    to: new Date(observedAtMs + MAX_STATE_GAP_MS + PADDING_AFTER_MS).toISOString(),
  };
}

function finiteTime(value: string, label: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new RangeError(`${label} must be a valid timestamp`);
  return parsed;
}

function round(value: number, precision = 1): number {
  return Number(value.toFixed(precision));
}

function hours(milliseconds: number): number {
  return round(Math.max(0, milliseconds) / 3_600_000, 2);
}

function classify(row: EvidenceRow): EvidenceClass {
  if (row.available !== 1) return "unknown";
  if (row.compressor_frequency_hz !== null && row.compressor_frequency_hz > 0) {
    return "confirmed-active";
  }
  if (row.power === 0) return "off";
  if (row.power === 1) return "possible-active";
  return "unknown";
}

function mergeIntervals(intervals: readonly PassiveInterval[]): PassiveInterval[] {
  const sorted = intervals
    .filter((interval) => interval.toMs > interval.fromMs)
    .sort((left, right) => left.fromMs - right.fromMs || left.toMs - right.toMs);
  const merged: PassiveInterval[] = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (!previous || interval.fromMs > previous.toMs) {
      merged.push({ ...interval });
      continue;
    }
    previous.toMs = Math.max(previous.toMs, interval.toMs);
  }
  return merged;
}

function duration(intervals: readonly PassiveInterval[]): number {
  return intervals.reduce((sum, interval) => sum + interval.toMs - interval.fromMs, 0);
}

function complement(
  excluded: readonly PassiveInterval[],
  fromMs: number,
  toMs: number,
): PassiveInterval[] {
  const result: PassiveInterval[] = [];
  let cursor = fromMs;
  for (const interval of mergeIntervals(excluded)) {
    const start = Math.max(fromMs, interval.fromMs);
    const end = Math.min(toMs, interval.toMs);
    if (start > cursor) result.push({ fromMs: cursor, toMs: start });
    cursor = Math.max(cursor, end);
  }
  if (cursor < toMs) result.push({ fromMs: cursor, toMs });
  return result;
}

/**
 * Drop unavailability reports that carry no more suggestion of compressor
 * activity than reporting silence would. The state-gap rule trusts an "off"
 * report for MAX_STATE_GAP_MS of silence, so "unknown" reports sitting between
 * two "off" reports no further apart than that are removed, and the earlier
 * report's reach continues exactly as if the blip had been silence. Silence
 * itself is never bridged: "off" reports further apart than the gap still
 * leave the stretch beyond the first report's reach unclassified. Without
 * this, a two-second availability flap per poll cycle, padded to thirty-five
 * excluded minutes, zeroed out a fully-off window.
 */
function withoutBridgedUnavailabilityBlips(
  points: readonly HeatPumpEvidencePoint[],
): HeatPumpEvidencePoint[] {
  const result: HeatPumpEvidencePoint[] = [];
  let index = 0;
  while (index < points.length) {
    const point = points[index]!;
    if (point.classification !== "unknown") {
      result.push(point);
      index += 1;
      continue;
    }
    // Skip the whole run of unknown points at once.
    let end = index;
    while (end < points.length && points[end]!.classification === "unknown") end += 1;
    const previous = points[index - 1];
    const next = points[end];
    const bridged = previous?.classification === "off"
      && next?.classification === "off"
      && next.time - (previous.untilTime ?? previous.time) <= MAX_STATE_GAP_MS;
    if (!bridged) result.push(...points.slice(index, end));
    index = end;
  }
  return result;
}

function pointClassSegments(
  points: readonly HeatPumpEvidencePoint[],
  fromMs: number,
  toMs: number,
): ClassifiedInterval[] {
  const result: ClassifiedInterval[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index]!;
    const next = points[index + 1];
    const end = Math.min(toMs, (point.untilTime ?? point.time) + MAX_STATE_GAP_MS, next?.time ?? toMs);
    const start = Math.max(fromMs, point.time);
    if (end > start) result.push({ fromMs: start, toMs: end, classification: point.classification });
  }
  return result;
}

function classAt(
  segments: readonly ClassifiedInterval[],
  index: number,
  time: number,
  absentClassification: EvidenceClass,
): { classification: EvidenceClass; index: number } {
  let current = index;
  while (current < segments.length && segments[current]!.toMs <= time) current += 1;
  const segment = segments[current];
  return {
    classification: segment && segment.fromMs <= time && segment.toMs > time
      ? segment.classification
      : absentClassification,
    index: current,
  };
}

function houseClass(classes: readonly EvidenceClass[]): EvidenceClass {
  if (classes.includes("confirmed-active")) return "confirmed-active";
  if (classes.includes("possible-active")) return "possible-active";
  if (classes.includes("unknown")) return "unknown";
  return "off";
}

function summaryProvenance(coverage: HeatPumpCoverage, windowMs: number) {
  return {
    policy: "verified-heat-pump-off-v2",
    stateGapMinutes: 5,
    paddingBeforeMinutes: 5,
    paddingAfterMinutes: 30,
    ...COVERAGE_MINIMUMS[coverage],
    windowHours: hours(windowMs),
    retainedSampleCount: 0,
    excludedSampleCount: 0,
  } as const;
}

export function buildHeatPumpExclusionWindow(input: {
  from: string;
  to: string;
  connectionIds: readonly string[];
  configuredConnectionIds?: readonly string[];
  points: readonly HeatPumpEvidencePoint[];
  truncated?: boolean;
  coverage?: HeatPumpCoverage;
}): HeatPumpExclusionWindow {
  const fromMs = finiteTime(input.from, "from");
  const toMs = finiteTime(input.to, "to");
  if (fromMs >= toMs) throw new RangeError("Heat-pump evidence range must be positive");
  const coverage = input.coverage ?? "window";
  const connectionIds = [...new Set(input.connectionIds)].sort(compareCodeUnits);
  const configuredConnectionIds = new Set(
    input.configuredConnectionIds ?? connectionIds,
  );
  if (connectionIds.length === 0) {
    return {
      fromMs,
      toMs,
      passiveIntervals: [{ fromMs, toMs }],
      summary: {
        ...summaryProvenance(coverage, toMs - fromMs),
        evidenceState: "not-present",
        heatPumpCount: 0,
        classifiedPercent: 100,
        verifiedOffHours: hours(toMs - fromMs),
        confirmedActiveHours: 0,
        possibleActiveHours: 0,
        unknownHours: 0,
        usableHours: hours(toMs - fromMs),
        excludedHours: 0,
        truncated: false,
      },
    };
  }

  const expandedFrom = fromMs - PADDING_AFTER_MS;
  const expandedTo = toMs + PADDING_BEFORE_MS;
  const byConnection = new Map(connectionIds.map((id) => [id, [] as HeatPumpEvidencePoint[]]));
  for (const point of input.points) {
    if (!Number.isFinite(point.time) || (point.untilTime ?? point.time) < expandedFrom - MAX_STATE_GAP_MS
      || point.time > expandedTo) continue;
    const series = byConnection.get(point.connectionId);
    if (series) series.push(point);
  }
  const segments = new Map([...byConnection].map(([id, points]) => [
    id,
    pointClassSegments(
      withoutBridgedUnavailabilityBlips(points.sort((left, right) => left.time - right.time)),
      expandedFrom,
      expandedTo,
    ),
  ]));
  const boundaries = new Set<number>([expandedFrom, expandedTo, fromMs, toMs]);
  for (const series of segments.values()) {
    for (const segment of series) {
      boundaries.add(segment.fromMs);
      boundaries.add(segment.toMs);
    }
  }
  const ordered = [...boundaries].sort((left, right) => left - right);
  const indices = new Map(connectionIds.map((id) => [id, 0]));
  const classified: ClassifiedInterval[] = [];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    const start = ordered[index]!;
    const end = ordered[index + 1]!;
    if (end <= start) continue;
    const classes = connectionIds.map((id) => {
      const found = classAt(
        segments.get(id) ?? [],
        indices.get(id) ?? 0,
        start,
        configuredConnectionIds.has(id) ? "unknown" : "off",
      );
      indices.set(id, found.index);
      return found.classification;
    });
    const classification = houseClass(classes);
    const previous = classified.at(-1);
    if (previous?.classification === classification && previous.toMs === start) previous.toMs = end;
    else classified.push({ fromMs: start, toMs: end, classification });
  }

  return summarizeHeatPumpWindow({
    fromMs,
    toMs,
    classified,
    coverage,
    heatPumpCount: connectionIds.length,
    truncated: Boolean(input.truncated),
  });
}

function summarizeHeatPumpWindow(input: {
  fromMs: number;
  toMs: number;
  classified: readonly ClassifiedInterval[];
  coverage: HeatPumpCoverage;
  heatPumpCount: number;
  truncated: boolean;
}): HeatPumpExclusionWindow {
  const { fromMs, toMs, classified, coverage, heatPumpCount, truncated } = input;
  const windowMs = toMs - fromMs;
  const provenance = summaryProvenance(coverage, windowMs);
  const rawInWindow = (classification: EvidenceClass) => mergeIntervals(classified
    .filter((segment) => segment.classification === classification)
    .map((segment) => ({
      fromMs: Math.max(fromMs, segment.fromMs),
      toMs: Math.min(toMs, segment.toMs),
    })));
  const confirmedActive = rawInWindow("confirmed-active");
  const possibleActive = rawInWindow("possible-active");
  const unknown = rawInWindow("unknown");
  const verifiedOff = rawInWindow("off");
  const classifiedMs = duration(confirmedActive) + duration(possibleActive) + duration(verifiedOff);
  const classifiedPercent = classifiedMs / windowMs * 100;

  const paddedExclusions = mergeIntervals(classified
    .filter((segment) => segment.classification !== "off")
    .map((segment) => ({
      fromMs: Math.max(fromMs, segment.fromMs - PADDING_BEFORE_MS),
      toMs: Math.min(toMs, segment.toMs + PADDING_AFTER_MS),
    })));
  const candidatePassive = complement(paddedExclusions, fromMs, toMs);
  const candidateUsableMs = duration(candidatePassive);
  const candidateUsablePercent = candidateUsableMs / windowMs * 100;
  const meetsCoverage = !truncated && candidateUsableMs > 0
    && classifiedPercent >= provenance.minimumClassifiedPercent
    && candidateUsablePercent >= provenance.minimumUsablePercent;
  const passiveIntervals = meetsCoverage ? candidatePassive : [];
  const usableMs = meetsCoverage ? candidateUsableMs : 0;
  const excludedMs = windowMs - usableMs;
  return {
    fromMs,
    toMs,
    passiveIntervals,
    summary: {
      ...provenance,
      evidenceState: !meetsCoverage
        ? "insufficient"
        : excludedMs <= 1_000
          ? "complete"
          : "partial",
      heatPumpCount,
      classifiedPercent: round(classifiedPercent, 1),
      verifiedOffHours: hours(duration(verifiedOff)),
      confirmedActiveHours: hours(duration(confirmedActive)),
      possibleActiveHours: hours(duration(possibleActive)),
      unknownHours: hours(duration(unknown)),
      usableHours: hours(usableMs),
      excludedHours: hours(excludedMs),
      truncated,
    },
  };
}

/**
 * Adds one time-ordered report to a connection's runs: it extends the last
 * run when it repeats that classification within the state gap.
 */
export function appendEvidenceRun(series: HeatPumpEvidencePoint[], point: HeatPumpEvidencePoint): void {
  const current = series.at(-1);
  const currentEnd = current ? current.untilTime ?? current.time : null;
  if (current && currentEnd !== null && current.classification === point.classification
    && point.time >= currentEnd && point.time - currentEnd <= MAX_STATE_GAP_MS) {
    current.untilTime = point.time;
  } else {
    series.push({ ...point, untilTime: point.time });
  }
}

export function loadHeatPumpExclusionWindow(
  database: ClimateDatabase,
  options: {
    houseId: string;
    from: string;
    to: string;
    configuredConnectionIds: readonly string[];
    coverage?: HeatPumpCoverage;
  },
): HeatPumpExclusionWindow {
  const { houseId, from, to, configuredConnectionIds, coverage = "window" } = options;
  const fromMs = finiteTime(from, "from");
  const toMs = finiteTime(to, "to");
  const queryFromMs = fromMs - PADDING_AFTER_MS - MAX_STATE_GAP_MS;
  const queryToMs = toMs + PADDING_BEFORE_MS;
  // Polls are stored as they arrive, so read them in time order and keep only
  // runs of identical classifications. Memory follows state changes, not the
  // poll rate, and the scan is bounded by the fastest plausible polling.
  const maximumRows = Math.ceil((queryToMs - queryFromMs) / FASTEST_POLL_MS + 1)
    * Math.max(1, configuredConnectionIds.length) * 2;
  const rows = database.db.prepare(`
    SELECT connection_id, observed_at,
      CAST(json_extract(state_json, '$.available') AS INTEGER) AS available,
      CAST(json_extract(state_json, '$.power') AS INTEGER) AS power,
      CAST(json_extract(state_json, '$.compressorFrequencyHz') AS REAL) AS compressor_frequency_hz
    FROM heat_pump_state_history
    WHERE house_id = ? AND observed_at >= ? AND observed_at <= ?
    ORDER BY observed_at, connection_id
  `).iterate(houseId, new Date(queryFromMs).toISOString(), new Date(queryToMs).toISOString()) as Iterable<EvidenceRow>;
  const runs = new Map<string, HeatPumpEvidencePoint[]>();
  let rowCount = 0;
  let truncated = false;
  for (const row of rows) {
    rowCount += 1;
    if (rowCount > maximumRows) {
      truncated = true;
      break;
    }
    const time = Date.parse(row.observed_at);
    if (!Number.isFinite(time)) continue;
    const series = runs.get(row.connection_id) ?? [];
    if (!runs.has(row.connection_id)) runs.set(row.connection_id, series);
    appendEvidenceRun(series, { connectionId: row.connection_id, time, classification: classify(row) });
  }
  return buildHeatPumpExclusionWindow({
    from,
    to,
    connectionIds: [...configuredConnectionIds, ...runs.keys()],
    configuredConnectionIds,
    points: [...runs.values()].flat(),
    truncated,
    coverage,
  });
}

export function isPassiveHeatPumpTime(window: HeatPumpExclusionWindow, timestamp: string | number): boolean {
  const time = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
  if (!Number.isFinite(time)) return false;
  if (window.summary.evidenceState === "not-present") return true;
  return isTimeWithinPassiveIntervals(window.passiveIntervals, time);
}

export function isTimeWithinPassiveIntervals(
  intervals: readonly PassiveInterval[] | undefined,
  time: number,
): boolean {
  return intervals === undefined
    || intervals.some((interval) => time >= interval.fromMs && time < interval.toMs);
}

/** Both endpoints must belong to the same uninterrupted passive interval. */
export function isTransitionWithinPassiveIntervals(
  intervals: readonly PassiveInterval[] | undefined,
  fromMs: number,
  toMs: number,
): boolean {
  return intervals === undefined || intervals.some((interval) => (
    fromMs >= interval.fromMs && toMs < interval.toMs
  ));
}

function isPassiveSample(
  window: HeatPumpExclusionWindow,
  sample: MeasurementSample,
  bucketMs: number,
): boolean {
  if (bucketMs === 0) return isPassiveHeatPumpTime(window, sample.timestamp);
  const start = Date.parse(sample.timestamp);
  // A bucket timestamp describes its start, not every observation it contains.
  return Number.isFinite(start) && (window.summary.evidenceState === "not-present"
    || window.passiveIntervals.some((interval) => (
      start >= interval.fromMs && start < interval.toMs && start + bucketMs <= interval.toMs
    )));
}

export function filterHeatPumpAffectedSamples(
  samples: readonly MeasurementSample[],
  window: HeatPumpExclusionWindow,
  bucketMs = 0,
): { samples: MeasurementSample[]; summary: HvacExclusionSummary } {
  const retained = samples.filter((sample) => isPassiveSample(window, sample, bucketMs));
  return {
    samples: retained,
    summary: {
      ...window.summary,
      retainedSampleCount: retained.length,
      excludedSampleCount: samples.length - retained.length,
    },
  };
}

export function filterHeatPumpAffectedSampleMap(
  samplesBySensor: ReadonlyMap<string, MeasurementSample[]>,
  window: HeatPumpExclusionWindow,
  bucketMs = 0,
): { samplesBySensor: Map<string, MeasurementSample[]>; summary: HvacExclusionSummary } {
  const result = new Map<string, MeasurementSample[]>();
  let retained = 0;
  let total = 0;
  for (const [sensorId, samples] of samplesBySensor) {
    const filtered = samples.filter((sample) => isPassiveSample(window, sample, bucketMs));
    result.set(sensorId, filtered);
    retained += filtered.length;
    total += samples.length;
  }
  return {
    samplesBySensor: result,
    summary: {
      ...window.summary,
      retainedSampleCount: retained,
      excludedSampleCount: total - retained,
    },
  };
}

export function withHeatPumpPointCounts(
  window: HeatPumpExclusionWindow,
  total: number,
  retained: number,
): HvacExclusionSummary {
  return {
    ...window.summary,
    retainedSampleCount: retained,
    excludedSampleCount: Math.max(0, total - retained),
  };
}
