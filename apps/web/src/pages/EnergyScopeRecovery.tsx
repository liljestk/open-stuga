import { useI18n } from "../i18n";
import { TriangleAlert } from "lucide-react";
import { energyScopeIssue } from "./energySummaryState";

export function EnergyScopeRecovery({ issue, retry, unavailable, retryUnavailable }: Readonly<{
  issue: "mode-changed" | "storage-unready" | null;
  retry: () => void;
  unavailable?: boolean;
  retryUnavailable?: () => void;
}>) {
  const { t } = useI18n();
  if (!issue) return unavailable ? <p className="energy-waiting" role="status">
    {t("energy.summaryUnavailable")} <button type="button" className="secondary-button" onClick={retryUnavailable}>{t("common.retry")}</button>
  </p> : null;
  const reload = issue === "mode-changed";
  return <p className="energy-waiting" role="alert">
    {t(reload ? "analytics.modeChanged" : "analytics.verifiedStorageUnavailable")}
    <button type="button" className="secondary-button" onClick={reload ? () => window.location.reload() : retry}>
      {t(reload ? "route.reload" : "common.retry")}
    </button>
  </p>;
}

export function EnergyOptimizerRecovery({ error, retry }: Readonly<{ error: unknown; retry: () => void }>) {
  const { t } = useI18n();
  if (!error) return null;
  const issue = energyScopeIssue({ error });
  if (issue) return <EnergyScopeRecovery issue={issue} retry={retry} />;
  return <p className="energy-waiting" role="status">
    <TriangleAlert size={17} aria-hidden="true" /> {t("energy.optimizer.unavailable")}
    <button type="button" className="secondary-button" onClick={retry}>{t("common.retry")}</button>
  </p>;
}
