import type { HvacExclusionSummary, ThermalIsolationEntry, MoistureResponseEntry } from "@climate-twin/contracts";
import { Notice } from "../../components/Notice";
import { useI18n, type TranslationKey } from "../../i18n";

interface PassiveComparisonEvidenceProps {
  title: TranslationKey;
  noSensorHelp: TranslationKey;
  sensors: readonly Pick<ThermalIsolationEntry | MoistureResponseEntry, "quality">[];
  heatPump: HvacExclusionSummary | undefined;
}

export function PassiveComparisonEvidence({
  title,
  noSensorHelp,
  sensors,
  heatPump,
}: Readonly<PassiveComparisonEvidenceProps>) {
  const { locale, t } = useI18n();
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const bestHours = Math.max(0, ...sensors.map((sensor) => sensor.quality.durationHours));
  const detail = heatPump?.truncated
    ? t("passiveComparison.truncated")
    : sensors.length === 0
      ? t(noSensorHelp)
      : t("passiveComparison.pairedHours", { hours: number.format(bestHours) });
  const showPumpHours = heatPump && heatPump.heatPumpCount > 0 && !heatPump.truncated;
  return <Notice tone="info" title={t(title)}>
    <p>{detail}</p>
    {showPumpHours && <p>{t("passiveComparison.pumpHours", {
      off: number.format(heatPump.usableHours),
      active: number.format(heatPump.confirmedActiveHours + heatPump.possibleActiveHours),
      unknown: number.format(heatPump.unknownHours),
    })}</p>}
  </Notice>;
}
