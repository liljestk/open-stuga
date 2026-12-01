import type { TranslationKey } from "../../i18n";

export function measurementScopeErrorCopy(code: unknown, canRetry = true): TranslationKey | undefined {
  if (code === "ANALYTICS_VERIFIED_STORAGE_UNREADY") {
    return canRetry ? "analytics.verifiedStorageRetry" : "analytics.verifiedStorageUnavailable";
  }
  if (code === "ANALYTICS_DATA_MODE_MISMATCH") return "analytics.modeChanged";
  return undefined;
}
