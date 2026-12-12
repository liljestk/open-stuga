import type { CardinalDirection } from "../outdoor/context";
import { Compass, Droplets, Eye, EyeOff, LoaderCircle, PauseCircle, Thermometer, TriangleAlert, Wind } from "lucide-react";
import { useEffect, useId, useState, type CSSProperties } from "react";
import type { UnitSystem } from "@climate-twin/contracts";
import { formatInTimeZone } from "../dateTime";
import type { OutdoorBoundaryContext, PlanEdge } from "../outdoor/context";
import { useI18n, type TranslationKey } from "../i18n";
import { readLocalStorage, subscribeToAccountStorageScope, writeLocalStorage } from "../browserStorage";

export interface OutdoorVisualizationState {
  context: OutdoorBoundaryContext | null;
  loading: boolean;
  unavailable: boolean;
  refreshFailed: boolean;
  hasLocation: boolean;
  replayActive: boolean;
  orientationDegrees?: number;
  timeZone: string;
  attribution?: string;
  station?: { name: string; distanceKm: number };
  conditionColors?: { temperature?: string; humidity?: string };
}

interface OutdoorConditionsBadgeProps {
  outdoor: OutdoorVisualizationState;
  units: UnitSystem;
  showCompass?: boolean;
}

const outdoorPanelPreferenceKey = "climate-twin-outdoor-panel";

function decimal(value: number, locale: string, digits = 1): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
}

export function formatOutdoorTemperature(value: number | undefined, units: UnitSystem, locale: string): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return units === "imperial"
    ? `${decimal(value * 9 / 5 + 32, locale)} °F`
    : `${decimal(value, locale)} °C`;
}

export function formatOutdoorWindSpeed(value: number | undefined, units: UnitSystem, locale: string): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return units === "imperial"
    ? `${decimal(value * 2.236936, locale)} mph`
    : `${decimal(value, locale)} m/s`;
}

export function formatOutdoorHumidity(value: number | undefined, locale: string): string | null {
  return typeof value === "number" && Number.isFinite(value) ? `${decimal(value, locale, 0)}%` : null;
}

function stationDistance(value: number, units: UnitSystem, locale: string): string {
  return units === "imperial"
    ? `${decimal(value * 0.621371, locale)} mi`
    : `${decimal(value, locale)} km`;
}

function edgeKey(edge: PlanEdge): TranslationKey {
  return `outdoor.edge.${edge}`;
}

function cardinalKey(cardinal: CardinalDirection): TranslationKey {
  return `outdoor.cardinal.${cardinal}`;
}

function observedTime(timestamp: string, locale: string, timeZone: string): string {
  const parsed = new Date(timestamp);
  if (!Number.isFinite(parsed.getTime())) return timestamp;
  return formatInTimeZone(parsed, locale, timeZone, { timeStyle: "short" });
}

export function outdoorWindFromKey(context?: OutdoorBoundaryContext | null): TranslationKey {
  return context?.forecastWindAt ? "outdoor.forecastWindFromAria" : "outdoor.windFromAria";
}

function outdoorWindReadout(
  context: OutdoorBoundaryContext | null,
  units: UnitSystem,
  { locale, t }: ReturnType<typeof useI18n>,
) {
  const speed = formatOutdoorWindSpeed(context?.conditions.windSpeedMps, units, locale);
  const gust = formatOutdoorWindSpeed(context?.conditions.windGustMps, units, locale);
  const direction = context?.windFromDegrees != null && context.windFromCardinal
    ? `${t(cardinalKey(context.windFromCardinal))} · ${decimal(context.windFromDegrees, locale, 0)}°`
    : null;
  const forecast = context?.forecastWindAt ? t("outdoor.forecastWind") : null;
  return { speed, gust, direction, forecast };
}

function outdoorTimeReadout(
  context: OutdoorBoundaryContext,
  timeZone: string,
  { locale, t }: ReturnType<typeof useI18n>,
) {
  return {
    observation: context.observedAt && t("outdoor.observedAt", { time: observedTime(context.observedAt, locale, timeZone) }),
    forecast: context.forecastWindAt && t("outdoor.forecastWindAt", { time: observedTime(context.forecastWindAt, locale, timeZone) }),
  };
}

export function OutdoorConditionsBadge({ outdoor, units, showCompass = false }: OutdoorConditionsBadgeProps) {
  const i18n = useI18n();
  const { locale, t } = i18n;
  const { context } = outdoor;
  const title = t(outdoor.replayActive ? "outdoor.replayTitle" : "outdoor.title");
  const panelId = useId();
  const [collapsed, setCollapsed] = useState(() => {
    const preference = readLocalStorage(outdoorPanelPreferenceKey);
    if (preference) return preference === "collapsed";
    return window.matchMedia?.("(max-width: 500px)").matches ?? false;
  });

  const setPanelCollapsed = (next: boolean) => {
    setCollapsed(next);
    writeLocalStorage(outdoorPanelPreferenceKey, next ? "collapsed" : "expanded");
  };

  useEffect(() => subscribeToAccountStorageScope(() => {
    const preference = readLocalStorage(outdoorPanelPreferenceKey);
    setCollapsed(preference ? preference === "collapsed" : (window.matchMedia?.("(max-width: 500px)").matches ?? false));
  }), []);

  if (!outdoor.hasLocation) return null;

  const { speed: outsideWind, gust: outsideGust, direction, forecast } = outdoorWindReadout(context, units, i18n);
  const collapsedWindSummary = [outsideWind, direction].filter(Boolean).join(" · ");

  if (collapsed) {
    return (
      <aside id={panelId} className="outdoor-context-card collapsed" aria-label={[title, t("outdoor.collapsed"), forecast, collapsedWindSummary].filter(Boolean).join(". ")}>
        <button
          type="button"
          className="outdoor-context-toggle"
          aria-expanded="false"
          aria-controls={panelId}
          aria-label={t("outdoor.expand")}
          title={t("outdoor.expand")}
          onClick={() => setPanelCollapsed(false)}
        >
          <Eye size={15} aria-hidden="true" />
          <span className="outdoor-collapsed-copy">
            <strong>{forecast ?? title}</strong>
            {collapsedWindSummary && <small className="outdoor-collapsed-wind"><Wind size={13} aria-hidden="true" />{collapsedWindSummary}</small>}
          </span>
        </button>
      </aside>
    );
  }

  const collapseControl = (
    <button
      type="button"
      className="outdoor-context-toggle"
      aria-expanded="true"
      aria-controls={panelId}
      aria-label={t("outdoor.collapse")}
      title={t("outdoor.collapse")}
      onClick={() => setPanelCollapsed(true)}
    >
      <EyeOff size={14} aria-hidden="true" />
    </button>
  );

  if (outdoor.replayActive && !context && !outdoor.loading) {
    return (
      <aside id={panelId} className="outdoor-context-card compact muted has-toggle" aria-label={t("outdoor.replayUnavailable")}>
        {collapseControl}
        <PauseCircle size={16} aria-hidden="true" />
        <span><strong>{title}</strong><small>{t("outdoor.replayUnavailable")}</small></span>
      </aside>
    );
  }

  if (!context && outdoor.loading) {
    return (
      <aside id={panelId} className="outdoor-context-card compact has-toggle" aria-label={t("outdoor.loading")}>
        {collapseControl}
        <LoaderCircle className="spin" size={16} aria-hidden="true" />
        <span><strong>{title}</strong><small>{t("outdoor.loading")}</small></span>
      </aside>
    );
  }

  if (!context && outdoor.unavailable) {
    return (
      <aside id={panelId} className="outdoor-context-card compact warning has-toggle" aria-label={t("outdoor.unavailable")}>
        {collapseControl}
        <TriangleAlert size={16} aria-hidden="true" />
        <span><strong>{title}</strong><small>{t("outdoor.unavailable")}</small></span>
      </aside>
    );
  }

  if (!context) return null;

  const outsideTemperature = formatOutdoorTemperature(context.conditions.temperatureC, units, locale);
  const outsideHumidity = formatOutdoorHumidity(context.conditions.relativeHumidityPercent, locale);
  const times = outdoorTimeReadout(context, outdoor.timeZone, i18n);
  const temperatureColor = outdoor.conditionColors?.temperature;
  const humidityColor = outdoor.conditionColors?.humidity;
  const temperatureStyle = temperatureColor
    ? ({ "--outdoor-condition-color": temperatureColor } as CSSProperties)
    : undefined;
  const humidityStyle = humidityColor
    ? ({ "--outdoor-condition-color": humidityColor } as CSSProperties)
    : undefined;
  const windwardSide = context.windwardEdge ? t(edgeKey(context.windwardEdge)) : null;
  const orientationKnown = outdoor.orientationDegrees !== undefined;
  const accessibleSummary = [
    outsideTemperature && t("outdoor.temperatureAria", { value: outsideTemperature }),
    outsideHumidity && t("outdoor.humidityAria", { value: outsideHumidity }),
    outsideWind && t("outdoor.windSpeedAria", { value: outsideWind }),
    outsideGust && t("outdoor.windGustAria", { value: outsideGust }),
    direction && t(outdoorWindFromKey(context), { value: direction }),
    windwardSide && t("outdoor.windwardAria", { edge: windwardSide }),
  ].filter(Boolean).join(". ");

  return (
    <aside id={panelId} className={`outdoor-context-card has-toggle ${context.stale ? "stale" : ""}`} aria-label={`${title}. ${accessibleSummary}`}>
      {collapseControl}
      <div className="outdoor-context-heading">
        <span><strong>{title}</strong>{times.observation && <small>{times.observation}</small>}</span>
        {context.stale && <b>{t("outdoor.stale")}</b>}
      </div>
      <div className="outdoor-context-values">
        {outsideTemperature && <span className={temperatureColor ? "outdoor-condition-color outdoor-temperature-condition" : undefined} style={temperatureStyle}><Thermometer size={15} aria-hidden="true" /><b>{outsideTemperature}</b></span>}
        {outsideHumidity && <span className={humidityColor ? "outdoor-condition-color outdoor-humidity-condition" : undefined} style={humidityStyle}><Droplets size={15} aria-hidden="true" /><b>{outsideHumidity}</b></span>}
        {(outsideWind || outsideGust || direction) && <span><Wind size={15} aria-hidden="true" /><b>{outsideWind ?? t("common.noData")}</b>{outsideGust && <small>{t("outdoor.gust", { value: outsideGust })}</small>}{direction && <small>{direction}</small>}</span>}
      </div>
      {times.forecast && <p className="outdoor-boundary-note"><Wind size={14} aria-hidden="true" />{times.forecast}</p>}
      {orientationKnown && windwardSide && (
        <p className="outdoor-boundary-note"><Compass size={14} aria-hidden="true" />{t("outdoor.windwardEdge", { edge: windwardSide })}</p>
      )}
      {!orientationKnown && (
        <p className="outdoor-boundary-note setup"><Compass size={14} aria-hidden="true" />{t("outdoor.orientationNeeded")}</p>
      )}
      {orientationKnown && context.windFromDegrees === null && (
        <p className="outdoor-boundary-note"><Wind size={14} aria-hidden="true" />{t("outdoor.directionUnavailable")}</p>
      )}
      {outdoor.refreshFailed && (
        <p className="outdoor-boundary-note warning"><TriangleAlert size={14} aria-hidden="true" />{t("outdoor.refreshFailed")}</p>
      )}
      {showCompass && orientationKnown && (
        <div className="outdoor-compass" aria-label={t("outdoor.compassAria", { degrees: decimal(outdoor.orientationDegrees!, locale, 0) })}>
          <span className="outdoor-compass-dial" aria-hidden="true"><i style={{ transform: `rotate(${-outdoor.orientationDegrees!}deg)` }}>↑</i><b>{t("orientation.northShort")}</b></span>
          <small>{t("outdoor.planTop", { degrees: decimal(outdoor.orientationDegrees!, locale, 0) })}</small>
        </div>
      )}
      <small className="outdoor-model-note">{t("outdoor.boundaryOnly")}</small>
      {(outdoor.attribution || outdoor.station) && (
        <small className="outdoor-badge-provenance">
          {outdoor.attribution}
          {outdoor.station && <span>{t("outdoor.station", { station: outdoor.station.name, distance: stationDistance(outdoor.station.distanceKm, units, locale) })}</span>}
        </small>
      )}
    </aside>
  );
}
