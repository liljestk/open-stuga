import type { AdaptiveHourlyEvidence, AdaptiveMetric } from "@climate-twin/contracts";
import {
  fitThermalForecastParameters, HOUR_MS, hourStart, lookup, profileForecaster, thermalForecaster, tuneProfileForecast,
  type HourlyValue, type ProfileForecastParameters, type ThermalForecastParameters,
} from "../forecast/models.js";

const DAY_MS = 24 * HOUR_MS;
export const CLIMATE_FIT_WINDOW_MS = 14 * DAY_MS;
const MAX_ORIGIN_AGE_HOURS = 3;

export type ClimateModelPolicy =
  | { kind: "daily-profile"; parameters: ProfileForecastParameters }
  | { kind: "thermal-relaxation"; tauHours: number };

/** Weather must be a closed observed hour with provenance, under the active weather location. */
export interface AdaptiveOutdoorHour extends HourlyValue { availableAt: number }

export interface ClimateInputs {
  target: ReadonlyMap<number, AdaptiveHourlyEvidence>;
  outdoor: ReadonlyMap<number, AdaptiveOutdoorHour>;
}

interface FrozenWeather {
  issuedAt: number;
  observed: ClimateInputs["outdoor"];
}

interface ForecastWindow {
  at: number;
  from: number;
  to: number;
}

function visibleHours(
  series: ReadonlyMap<number, AdaptiveOutdoorHour>,
  { at, from, to }: { at: number; from: number; to: number },
): HourlyValue[] {
  const visible: HourlyValue[] = [];
  for (let time = from; time < to; time += HOUR_MS) {
    const point = series.get(time);
    if (point && point.availableAt <= at) visible.push({ time, value: point.value });
  }
  return visible;
}

export function outdoorHours(points: readonly AdaptiveOutdoorHour[]): Map<number, AdaptiveOutdoorHour> {
  const seen = new Set<number>();
  const valid = new Map<number, AdaptiveOutdoorHour>();
  for (const point of points) {
    if (seen.has(point.time)) {
      valid.delete(point.time);
      continue;
    }
    seen.add(point.time);
    if (Number.isSafeInteger(point.time) && point.time % HOUR_MS === 0 && Number.isFinite(point.value)
      && Number.isSafeInteger(point.availableAt) && point.availableAt >= point.time + HOUR_MS) valid.set(point.time, point);
  }
  return valid;
}

export function climateWeatherAtIssue(
  points: readonly AdaptiveOutdoorHour[], { cutoff, issuedAt }: { cutoff: number; issuedAt: number },
) {
  return {
    baseline: outdoorHours(points.filter(({ availableAt }) => availableAt <= cutoff)),
    sinceFreeze: outdoorHours(points.filter(({ availableAt }) => availableAt > cutoff && availableAt <= issuedAt)),
  };
}

export function tuneClimatePolicies(input: ClimateInputs, metric: AdaptiveMetric, at: number): ClimateModelPolicy[] {
  const window = { at, from: at - 7 * DAY_MS, to: at };
  const history = visibleHours(input.target, window);
  const candidates: ClimateModelPolicy[] = [];
  const profile = tuneProfileForecast(history, at - HOUR_MS);
  if (profile) candidates.push({ kind: "daily-profile", parameters: profile });
  if (metric === "temperature") {
    const thermal = fitThermalForecastParameters(history, {
      outdoor: lookup(visibleHours(input.outdoor, window)), until: at - HOUR_MS,
    });
    if (thermal) candidates.push({ kind: "thermal-relaxation", tauHours: thermal.tauHours });
  }
  return candidates;
}

function recentKnownTarget(target: ClimateInputs["target"], at: number, knownAt: number): AdaptiveHourlyEvidence | null {
  for (let lag = 1; lag <= MAX_ORIGIN_AGE_HOURS; lag++) {
    const point = target.get(at - lag * HOUR_MS);
    if (point && point.availableAt <= knownAt) return point;
  }
  return null;
}

export interface ClimateBaselinePredictions {
  persistence: number | null;
  seasonal: number | null;
}

export function climateBaselines(target: ClimateInputs["target"], at: number, knownAt = at): ClimateBaselinePredictions {
  const seasonal = target.get(at - DAY_MS);
  return {
    persistence: recentKnownTarget(target, at, knownAt)?.value ?? null,
    seasonal: seasonal && seasonal.availableAt <= knownAt ? seasonal.value : null,
  };
}

/** Parameters are fitted at most once each UTC day against preceding observations. */
export class CausalClimatePredictor {
  #fitAt = Number.NEGATIVE_INFINITY;
  #thermal: ThermalForecastParameters | null = null;

  constructor(private readonly input: ClimateInputs, private readonly policy: ClimateModelPolicy) {}

  #thermalParameters(at: number, tauHours: number): ThermalForecastParameters | null {
    const day = Math.floor(at / DAY_MS) * DAY_MS;
    if (day !== this.#fitAt) {
      this.#fitAt = day;
      const window = { at: day, from: day - CLIMATE_FIT_WINDOW_MS, to: day };
      this.#thermal = fitThermalForecastParameters(visibleHours(this.input.target, window), {
        outdoor: lookup(visibleHours(this.input.outdoor, window)), until: day - HOUR_MS, fixedTauHours: tauHours,
      });
    }
    return this.#thermal;
  }

  predict(at: number, knownAt = at): number | null {
    if (knownAt > at) return null;
    return this.#predict({ at, knownAt, anchor: at });
  }

  /** Project the original indoor state and fit. Replay may supply a separate weather driver. */
  predictFrozen(at: number, cutoff: number, weather?: FrozenWeather): number | null {
    const anchor = hourStart(cutoff) + HOUR_MS;
    if (at < anchor || (weather && (weather.issuedAt < cutoff || weather.issuedAt > at))) return null;
    return this.#predict({ at, knownAt: cutoff, anchor, ...(weather ? { weather } : {}) });
  }

  #predict({ at, knownAt, anchor, weather }: {
    at: number; knownAt: number; anchor: number; weather?: FrozenWeather;
  }): number | null {
    const origin = recentKnownTarget(this.input.target, anchor, knownAt);
    if (!origin) return null;
    const window = { at: knownAt, from: anchor - CLIMATE_FIT_WINDOW_MS, to: anchor };
    const history = visibleHours(this.input.target, window);
    const steps = (at - origin.time) / HOUR_MS;
    const driver = weather
      ? lookup(visibleHours(weather.observed, { at: weather.issuedAt, from: origin.time, to: at }))
      : null;
    return this.#forecast(history, { window, driver })?.forecast(origin.time, origin.value, steps)?.at(-1) ?? null;
  }

  #forecast(history: HourlyValue[], { window, driver }: { window: ForecastWindow; driver: ReturnType<typeof lookup> | null }) {
    if (this.policy.kind === "daily-profile") return profileForecaster(history, this.policy.parameters);
    const parameters = this.#thermalParameters(window.at, this.policy.tauHours);
    const outdoor = lookup(visibleHours(this.input.outdoor, window));
    const knownOutdoor = driver ? (time: number) => outdoor(time) ?? driver(time) : outdoor;
    return parameters && thermalForecaster(history, knownOutdoor, parameters);
  }
}
