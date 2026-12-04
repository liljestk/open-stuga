import type { ReactNode } from "react";
import { ChartLine } from "lucide-react";
import { RefreshButton } from "../../components/RefreshButton";
import { useI18n } from "../../i18n";

export function AnalyticsPageFrame({ children, blockingIssue, refresh, refreshing }: Readonly<{
  children: ReactNode;
  blockingIssue: "mode-changed" | "storage-unready" | null;
  refresh: () => void;
  refreshing: boolean;
}>) {
  const { t } = useI18n();
  return <>
    <header className="page-heading analytics-page-heading">
      <div>
        <span className="eyebrow"><ChartLine size={14} aria-hidden="true" />{t("analytics.eyebrow")}</span>
        <h1>{t("analytics.title")}</h1>
        <p>{t("analytics.description")}</p>
      </div>
      {blockingIssue === "mode-changed"
        ? <RefreshButton onClick={() => window.location.reload()} busy={false} label={t("route.reload")} />
        : <RefreshButton onClick={refresh} busy={refreshing} />}
    </header>
    {blockingIssue ? <p className="inline-error" role="alert">{t(blockingIssue === "mode-changed"
      ? "analytics.modeChanged" : "analytics.verifiedStorageUnavailable")}</p> : children}
  </>;
}
