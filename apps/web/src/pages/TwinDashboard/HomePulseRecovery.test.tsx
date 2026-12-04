import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiRequestError } from "../../api";
import { queryClient } from "../../data/queryClient";
import { queryKeys } from "../../data/queryKeys";
import { createDemoState } from "../../domain";
import { I18nProvider } from "../../i18n";
import { monitoringDetail, monitoringSummary } from "../../monitoringTestSupport";
import { HomePulsePanelData } from "./HomePulsePanel";

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

it.each([
  [503, "ANALYTICS_VERIFIED_STORAGE_UNREADY", "Try again", /Check the prepared stores/i],
  [409, "ANALYTICS_DATA_MODE_MISMATCH", "Reload Stugu", /The data mode changed/i],
] as const)("withdraws cached all-clear evidence after %i %s", async (status, code, action, message) => {
  const state = createDemoState();
  const house = state.houses[0]!;
  const sensor = state.sensors.find((candidate) => candidate.houseId === house.id)!;
  const response = {
    ...monitoringDetail(monitoringSummary({
      houseId: house.id, coverage: { enabledSensors: 1, freshSensors: 1 },
    }), []),
    dataMode: "live" as const,
  };
  const key = queryKeys.homeMonitoring(house.id, "live");
  const read = vi.spyOn(api, "homeMonitoring")
    .mockRejectedValueOnce(new ApiRequestError(status, code, "Unavailable"))
    .mockResolvedValue(response);
  queryClient.setQueryData(key, response);
  const user = userEvent.setup();
  render(<I18nProvider><HomePulsePanelData
    house={house} sensors={[sensor]} dataMode="real" latestMeasurements={{}} measurementHistory={{}}
    alerts={[]} alertRules={[]} weather={null} referenceTime={Date.now()} onOpenTarget={vi.fn()}
  /></I18nProvider>);
  expect(screen.getByText("No action is being suggested right now.")).toBeTruthy();
  await act(() => queryClient.invalidateQueries({ queryKey: key }));
  expect((await screen.findByRole("alert")).textContent).toMatch(message);
  expect(screen.queryByText("No action is being suggested right now.")).toBeNull();
  expect(queryClient.getQueryData(key)).toEqual(response);
  expect(read).toHaveBeenCalledTimes(1);

  const recovery = screen.getByRole("button", { name: action });
  if (status === 503) {
    await user.click(recovery);
    expect(await screen.findByText("No action is being suggested right now.")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
  } else {
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  }
});
