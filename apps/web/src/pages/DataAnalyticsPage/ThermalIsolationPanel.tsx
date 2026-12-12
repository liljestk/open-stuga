import { useCallback, useEffect, useMemo, useState } from "react";
import { Gauge, Home, Layers3, ShieldCheck, Thermometer, TriangleAlert } from "lucide-react";
import type {
  House,
  ThermalIsolationEntry,
  ThermalIsolationInsight,
  ThermalIsolationResult,
  UnitSystem,
} from "@climate-twin/contracts";
import { useI18n, type TranslationKey } from "../../i18n";
import { useThermalIsolation } from "../../data/analytics/useThermalIsolation";
import { measurementScopeErrorCopy } from "../../data/analytics/measurementScopeError";
import { DerivedArtifactNotices } from "../../components/DerivedArtifactNotices";
import { RefreshButton } from "../../components/RefreshButton";
import { PassiveComparisonEvidence } from "./PassiveComparisonEvidence";

interface ThermalIsolationPanelProps {
  house: House;
  units: UnitSystem;
  dataMode: "demo" | "real" | "unknown";
  embedded?: boolean;
  canRefresh?: boolean;
}

const WINDOW_OPTIONS = [24, 7 * 24, 14 * 24] as const;

function errorCopy(errorCode: string | null, errorStatus: number | null, canRefresh: boolean): {
  title: TranslationKey;
  help: TranslationKey;
} {
  const scopeHelp = measurementScopeErrorCopy(errorCode, canRefresh);
  if (scopeHelp) return { title: "isolation.error", help: scopeHelp };
  if (errorCode === "THERMAL_SCOPE_TOO_LARGE") {
    return { title: "isolation.errorScope", help: "isolation.errorScopeHelp" };
  }
  if (errorCode === "RANGE_TOO_LARGE") {
    return { title: "isolation.errorRange", help: "isolation.errorRangeHelp" };
  }
  if (errorCode === "TELEMETRY_ARCHIVE_REQUIRED") {
    return { title: "isolation.errorHistory", help: "isolation.errorHistoryHelp" };
  }
  if ((errorStatus === 404 && errorCode === null) || errorStatus === 501) {
    return { title: "isolation.errorUnavailable", help: "isolation.errorUnavailableHelp" };
  }
  return { title: "isolation.error", help: "isolation.errorHelp" };
}

function numeric(value: number | null, locale: string, digits = 1): string {
  return value === null ? "—" : new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
}

function temperatureSpread(value: number | null, locale: string, units: UnitSystem): string {
  if (value === null) return "—";
  const converted = units === "imperial" ? value * 9 / 5 : value;
  return `${numeric(converted, locale, 2)} ${units === "imperial" ? "°F" : "°C"}`;
}

/** With `t`, the score carries its 90% bootstrap interval when the bounds differ after rounding. */
function scoreLabel(entry: ThermalIsolationEntry, locale: string, t?: ReturnType<typeof useI18n>["t"]): string {
  if (entry.score === null) return "—";
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const { scoreLow, scoreHigh } = entry.quality;
  const score = format.format(entry.score);
  return t && scoreLow !== null && scoreHigh !== null && format.format(scoreLow) !== format.format(scoreHigh)
    ? t("isolation.scoreInterval", { score, low: format.format(scoreLow), high: format.format(scoreHigh) })
    : score;
}

function evidenceReason(entry: ThermalIsolationEntry): TranslationKey {
  if (entry.warnings.includes("NO_TEMPERATURE_SENSOR")) return "isolation.reason.noSensor";
  if (entry.warnings.includes("MODEL_NOT_IDENTIFIABLE")) return "isolation.reason.model";
  if (entry.warnings.includes("CALIBRATION_WINDOW_TOO_SHORT")) return "isolation.reason.shortWindow";
  if (entry.warnings.includes("INSUFFICIENT_OVERLAP")) return "isolation.reason.overlap";
  return "isolation.reason.unknown";
}

function InsightCard({
  insight,
  entries,
  locale,
  units,
}: Readonly<{
  insight: ThermalIsolationInsight;
  entries: ThermalIsolationEntry[];
  locale: string;
  units: UnitSystem;
}>) {
  const { t } = useI18n();
  const labels = insight.scopeIds.map((scopeId) => entries.find((entry) => entry.scope.id === scopeId)?.scope.label ?? scopeId);
  const limitedEvidence = insight.code === "LIMITED_EVIDENCE";
  const fullCoverage = limitedEvidence && insight.value >= 100;
  const detail = insight.code === "LOWEST_BUFFERING_ROOM"
    ? t("isolation.insight.weakestDetail", { room: labels[0] ?? "—", score: numeric(insight.value, locale, 0) })
    : insight.code === "FLOOR_CONTRAST"
      ? t("isolation.insight.floorDetail", { high: labels[0] ?? "—", low: labels[1] ?? "—", points: numeric(insight.value, locale, 1) })
      : insight.code === "ROOM_SENSOR_SPREAD"
        ? t("isolation.insight.spreadDetail", { room: labels[0] ?? "—", spread: temperatureSpread(insight.value, locale, units) })
        : fullCoverage
          ? t("isolation.insight.confidenceDetail")
          : t("isolation.insight.coverageDetail", { percent: numeric(insight.value, locale, 1) });
  const title = fullCoverage
    ? t("isolation.insight.LIMITED_CONFIDENCE")
    : t(`isolation.insight.${insight.code}`);
  return <article className={`isolation-insight ${limitedEvidence ? "warning" : ""}`}>
    {limitedEvidence ? <TriangleAlert size={16} aria-hidden="true" /> : <Gauge size={16} aria-hidden="true" />}
    <div><strong>{title}</strong><p>{detail}</p></div>
  </article>;
}

function ComparisonRows({
  result,
  locale,
  units,
}: Readonly<{ result: ThermalIsolationResult; locale: string; units: UnitSystem }>) {
  const { t } = useI18n();
  const floors = result.entries.filter((entry) => entry.scope.type === "floor");
  const rooms = result.entries.filter((entry) => entry.scope.type === "room");
  const rows = floors.flatMap((floor) => [floor, ...rooms.filter((room) => room.scope.parentId === floor.scope.id)]);
  return <div className="isolation-table-wrap" role="region" aria-label={t("isolation.comparisonTable")} tabIndex={0}>
    <table className="isolation-table">
      <caption className="sr-only">{t("isolation.comparisonTable")}</caption>
      <thead><tr>
        <th scope="col">{t("isolation.scope")}</th>
        <th scope="col">{t("isolation.score")}</th>
        <th scope="col">{t("isolation.timeConstant")}</th>
        <th scope="col">{t("isolation.response24h")}</th>
        <th scope="col">{t("isolation.temperatureSpread")}</th>
        <th scope="col">{t("isolation.confidence")}</th>
      </tr></thead>
      <tbody>{rows.map((entry) => <tr key={entry.scope.id} className={entry.scope.type}>
        <th scope="row"><span className="isolation-scope-label">{entry.scope.type === "floor" ? <Layers3 size={14} aria-hidden="true" /> : <span className="isolation-room-indent" aria-hidden="true">↳</span>}<span>{entry.scope.label}</span>{entry.scope.type === "room" && entry.rank !== null && <small>#{entry.rank}</small>}</span></th>
        <td><span className={`isolation-score-pill ${entry.rating ?? "unavailable"}`} title={t("isolation.scoreIntervalHint")}>{scoreLabel(entry, locale, t)}</span></td>
        <td>{entry.metrics.effectiveTimeConstantHours === null ? "—" : t("isolation.hours", { value: numeric(entry.metrics.effectiveTimeConstantHours, locale, 1) })}</td>
        <td>{entry.metrics.outdoorResponseAfter24HoursPct === null ? "—" : `${numeric(entry.metrics.outdoorResponseAfter24HoursPct, locale, 1)}%`}</td>
        <td>{temperatureSpread(entry.metrics.typicalTemperatureSpreadC, locale, units)}</td>
        <td><span className={`isolation-confidence ${entry.confidence}`}>{t(`isolation.confidence.${entry.confidence}`)}</span></td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function ThermalIsolationPanel({ house, units, dataMode, embedded = false, canRefresh = true }: Readonly<ThermalIsolationPanelProps>) {
  const { locale, t } = useI18n();
  const [windowHours, setWindowHours] = useState<number>(7 * 24);
  const activeDataMode = dataMode === "real" ? "live" as const : "demo" as const;
  const { result, status, loading, recalculating, error, errorCode, errorStatus, errorDetail, run } = useThermalIsolation(house.id, activeDataMode);
  const errorMessage = errorCopy(errorCode, errorStatus, canRefresh);

  const load = useCallback(() => {
    void run({ windowDays: (windowHours / 24) as 1 | 7 | 14 });
  }, [run, windowHours]);
  const refresh = useCallback(() => {
    void run({ windowDays: (windowHours / 24) as 1 | 7 | 14 }, true);
  }, [run, windowHours]);

  useEffect(() => {
    if (dataMode !== "unknown") load();
  }, [dataMode, load]);

  const houseEntry = result?.entries.find((entry) => entry.scope.type === "house") ?? null;
  const sensorEntries = result?.entries.filter((entry) => entry.scope.type === "sensor") ?? [];
  const entryById = useMemo(() => new Map(result?.entries.map((entry) => [entry.scope.id, entry]) ?? []), [result]);
  const noScore = Boolean(houseEntry && houseEntry.score === null);
  const demoEstimate = Boolean(dataMode === "demo" && houseEntry && houseEntry.score !== null);
  const technicalError = [
    errorStatus === null ? null : `HTTP ${errorStatus}`,
    errorCode,
    errorDetail,
  ].filter((item): item is string => Boolean(item)).join(" · ");

  return <section className={`${embedded ? "analytics-tool-content" : "panel"} thermal-isolation-panel`} aria-label={embedded ? t("isolation.title") : undefined} aria-labelledby={embedded ? undefined : "thermal-isolation-title"}>
    {embedded ? <div className="isolation-embedded-toolbar">
      <div className="isolation-controls">
        <label className="field"><span>{t("isolation.window")}</span><select value={windowHours} onChange={(event) => setWindowHours(Number(event.target.value))}>
          {WINDOW_OPTIONS.map((hours) => <option key={hours} value={hours}>{hours === 24 ? t("isolation.window24h") : t("isolation.windowDays", { count: hours / 24 })}</option>)}
        </select></label>
        {canRefresh && <RefreshButton onClick={refresh} busy={recalculating} disabled={loading || dataMode === "unknown"} label={t("derived.recalculate")} busyLabel={t("derived.recalculating")} />}
      </div>
    </div> : <header className="panel-header isolation-panel-header">
      <div><span className="eyebrow"><ShieldCheck size={13} aria-hidden="true" />{t("isolation.eyebrow")}</span><h2 id="thermal-isolation-title">{t("isolation.title")}</h2><p>{t("isolation.description")}</p></div>
      <div className="isolation-controls">
        <label className="field"><span>{t("isolation.window")}</span><select value={windowHours} onChange={(event) => setWindowHours(Number(event.target.value))}>
          {WINDOW_OPTIONS.map((hours) => <option key={hours} value={hours}>{hours === 24 ? t("isolation.window24h") : t("isolation.windowDays", { count: hours / 24 })}</option>)}
        </select></label>
        {canRefresh && <RefreshButton onClick={refresh} busy={recalculating} disabled={loading || dataMode === "unknown"} label={t("derived.recalculate")} busyLabel={t("derived.recalculating")} />}
      </div>
    </header>}

    {loading && !result && <output className="isolation-loading">{t("derived.loading")}</output>}
    <DerivedArtifactNotices status={status} hasResult={Boolean(result)} canRefresh={canRefresh} />
    {error && <div className="isolation-error" role="alert"><TriangleAlert size={18} aria-hidden="true" /><div><strong>{t(errorMessage.title)}</strong><p>{t(errorMessage.help, { action: t("derived.recalculate") })}</p>{technicalError && <details><summary>{t("bootstrap.technicalDetails")}</summary><code>{technicalError}</code></details>}</div></div>}
    {demoEstimate && <div className="isolation-evidence-state demo" role="status"><ShieldCheck size={18} aria-hidden="true" /><div><strong>{t("isolation.demoEvidence")}</strong><p>{t("isolation.demoEvidenceHelp")}</p></div></div>}
    {noScore && result && <PassiveComparisonEvidence
      title="isolation.noRecordedData"
      noSensorHelp="isolation.reason.noSensor"
      sensors={sensorEntries}
      heatPump={result.methodology.hvacExclusion}
    />}
    {noScore && result && sensorEntries.length > 0 && <details className="isolation-sensor-details">
      <summary>{t("isolation.sensorDetails", { count: sensorEntries.length })}</summary>
      <div className="isolation-unavailable-evidence">
      <p>{t("isolation.evidenceRange", {
        from: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: house.timezone }).format(new Date(result.from)),
        to: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: house.timezone }).format(new Date(result.to)),
      })}</p>
      <ul>{sensorEntries.map((entry) => <li key={entry.scope.id}>
        <strong>{entry.scope.label}</strong><p>{t("passiveComparison.sensorHours", { hours: numeric(entry.quality.durationHours, locale, 1) })}</p>
        {entry.score === null && <p>{t(evidenceReason(entry))}</p>}
      </li>)}</ul>
      </div>
    </details>}
    {houseEntry && !noScore && <>
      <div className="isolation-house-summary">
        <article className={`isolation-score-card ${houseEntry.rating ?? "unavailable"}`}>
          <div className="isolation-score-icon"><Home size={19} aria-hidden="true" /></div>
          <div><span>{t("isolation.houseScore")}</span><strong>{scoreLabel(houseEntry, locale)}<small>/100</small></strong><p>{houseEntry.rating ? t(`isolation.rating.${houseEntry.rating}`) : t("isolation.collecting")}</p></div>
        </article>
        <dl className="isolation-house-metrics">
          <div><dt><Thermometer size={14} aria-hidden="true" />{t("isolation.response24h")}</dt><dd>{houseEntry.metrics.outdoorResponseAfter24HoursPct === null ? "—" : `${numeric(houseEntry.metrics.outdoorResponseAfter24HoursPct, locale, 1)}%`}</dd></div>
          <div><dt><Gauge size={14} aria-hidden="true" />{t("isolation.halfResponse")}</dt><dd>{houseEntry.metrics.halfResponseHours === null ? "—" : t("isolation.hours", { value: numeric(houseEntry.metrics.halfResponseHours, locale, 1) })}</dd></div>
          <div><dt><Layers3 size={14} aria-hidden="true" />{t("isolation.sensorEvidence")}</dt><dd>{t("isolation.sensorCount", { eligible: houseEntry.eligibleSensorCount, total: houseEntry.sensorCount })}</dd></div>
          <div><dt><ShieldCheck size={14} aria-hidden="true" />{t("isolation.confidence")}</dt><dd><span className={`isolation-confidence ${houseEntry.confidence}`}>{t(`isolation.confidence.${houseEntry.confidence}`)}</span></dd></div>
        </dl>
      </div>

      {result && result.insights.length > 0 && <div className="isolation-insights">{result.insights.map((insight) => <InsightCard key={`${insight.code}-${insight.scopeIds.join("-")}`} insight={insight} entries={result.entries} locale={locale} units={units} />)}</div>}

      {result && <ComparisonRows result={result} locale={locale} units={units} />}

      {result && <details className="isolation-sensor-details">
        <summary>{t("isolation.sensorDetails", { count: sensorEntries.length })}</summary>
        <div className="isolation-table-wrap"><table className="isolation-table sensor-table">
          <thead><tr><th scope="col">{t("isolation.sensor")}</th><th scope="col">{t("isolation.room")}</th><th scope="col">{t("isolation.score")}</th><th scope="col">{t("isolation.timeConstant")}</th><th scope="col">{t("isolation.validationMae")}</th><th scope="col">{t("isolation.confidence")}</th></tr></thead>
          <tbody>{sensorEntries.map((entry) => <tr key={entry.scope.id}><th scope="row">{entry.scope.label}</th><td>{entry.scope.parentId ? entryById.get(entry.scope.parentId)?.scope.label ?? "—" : "—"}</td><td>{scoreLabel(entry, locale, t)}</td><td>{entry.metrics.effectiveTimeConstantHours === null ? "—" : t("isolation.hours", { value: numeric(entry.metrics.effectiveTimeConstantHours, locale, 1) })}</td><td>{entry.quality.validationMaeC === null ? "—" : temperatureSpread(entry.quality.validationMaeC, locale, units)}</td><td><span className={`isolation-confidence ${entry.confidence}`}>{t(`isolation.confidence.${entry.confidence}`)}</span></td></tr>)}</tbody>
        </table></div>
      </details>}

      <p className="isolation-method-note">{t("isolation.methodNote")}</p>
    </>}
    {!loading && !error && !houseEntry && !status && <p className="analytics-no-gaps">{t("isolation.collectingHelp")}</p>}
  </section>;
}
