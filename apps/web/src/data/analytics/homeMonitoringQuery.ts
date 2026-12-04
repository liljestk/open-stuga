import { useQuery } from "@tanstack/react-query";
import type { DataMode } from "@climate-twin/contracts";
import { api, ApiRequestError } from "../../api";
import { queryClient, shouldRetryServerQuery } from "../queryClient";
import { queryKeys } from "../queryKeys";
import { measurementScopeErrorCopy } from "./measurementScopeError";

function monitoringScopeCopy(error: unknown) {
  return error instanceof ApiRequestError ? measurementScopeErrorCopy(error.code, false) : undefined;
}

function shouldRetryMonitoring(failureCount: number, error: unknown): boolean {
  return !monitoringScopeCopy(error) && shouldRetryServerQuery(failureCount, error);
}

export function useHomeMonitoringCollectionQuery(
  dataMode: DataMode,
  enabled = true,
) {
  const query = useQuery({
    queryKey: queryKeys.homeMonitoringCollection(dataMode),
    queryFn: ({ signal }) => api.homeMonitoringCollection(dataMode, signal),
    enabled,
    staleTime: 5_000,
    retry: shouldRetryMonitoring,
  }, queryClient);
  return { ...query, data: monitoringScopeCopy(query.error) ? undefined : query.data };
}

export function useHomeMonitoringQuery(
  houseId: string,
  dataMode: DataMode,
  enabled = true,
) {
  const query = useQuery({
    queryKey: queryKeys.homeMonitoring(houseId, dataMode),
    queryFn: ({ signal }) => api.homeMonitoring(houseId, dataMode, signal),
    enabled: Boolean(houseId) && enabled,
    staleTime: 5_000,
    retry: shouldRetryMonitoring,
  }, queryClient);
  const scopeError = monitoringScopeCopy(query.error);
  return { ...query, scopeError, data: scopeError ? undefined : query.data };
}
