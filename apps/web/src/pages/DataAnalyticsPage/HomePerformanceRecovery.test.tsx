import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DurableDerivedAnalyticsResponse, HomePerformanceResponse } from "@climate-twin/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiRequestError } from "../../api";
import { queryClient } from "../../data/queryClient";
import { createDemoState } from "../../domain";
import { I18nProvider } from "../../i18n";
import { HomePerformancePanel } from "./HomePerformancePanel";

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

it("re-reads after a failed verified calculation and follows the requested recalculation", async () => {
  const { houses, measurementDefinitions } = createDemoState();
  const house = houses[0]!;
  const response: DurableDerivedAnalyticsResponse<HomePerformanceResponse> = {
    apiVersion: "1.0", kind: "home-performance", houseId: house.id, dataMode: "live",
    windowDays: 30, cutoff: "2026-07-14T12:00:00.000Z", state: "idle",
    stale: false, result: null, artifact: null, job: null,
  };
  const read = vi.spyOn(api, "homePerformance").mockResolvedValue(response);
  const recalculate = vi.spyOn(api, "refreshHomePerformance")
    .mockRejectedValueOnce(new ApiRequestError(503, "ANALYTICS_VERIFIED_STORAGE_UNREADY", "Storage unavailable"))
    .mockResolvedValueOnce({ ...response, state: "queued" });
  const user = userEvent.setup();
  const panel = (revision: number) => <I18nProvider><HomePerformancePanel
    house={house} definitions={measurementDefinitions} dataMode="real" refreshRevision={revision}
  /></I18nProvider>;
  const view = render(panel(0));
  await waitFor(() => expect(read).toHaveBeenCalledWith(house.id, "live", expect.any(AbortSignal)));

  await user.click(screen.getByRole("button", { name: "Recalculate" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Check the prepared stores, then choose Recalculate/);
  view.rerender(panel(1));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(recalculate).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole("button", { name: "Recalculate" }));
  expect(await screen.findByText("Queued to recalculate")).toBeTruthy();
  expect(recalculate).toHaveBeenLastCalledWith(house.id, "live");
  expect(screen.queryByRole("alert")).toBeNull();
});
