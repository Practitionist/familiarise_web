/**
 * The Summary's export menu: owner only, opened and chosen from the keyboard, it
 * asks the export route for the year picked and says so when the download fails.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { EarningsSummary } from "@/app/dashboard/consultant/[consultantId]/(features)/earnings/EarningsBuckets";
import { earningsExportQuerySchema } from "@/schemas/consultant-earnings";
import { data } from "../fixtures/consultant-earnings-response";

const originalFetch = global.fetch;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
let saved: string[];

beforeEach(() => {
  saved = [];
  URL.createObjectURL = vi.fn(() => "blob:export");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    function click(this: HTMLAnchorElement) {
      saved.push(this.download);
    },
  );
});
afterEach(() => {
  global.fetch = originalFetch;
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  vi.restoreAllMocks();
});

function show(isOwnDashboard: boolean) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <EarningsSummary
        consultantId="c_1"
        data={data}
        isOwnDashboard={isOwnDashboard}
        // 00:30 IST on 1 April 2027: the new year has begun in India, not in UTC.
        now={new Date("2027-03-31T19:00:00Z")}
      />
    </QueryClientProvider>,
  );
}

const trigger = () =>
  screen.getByRole("button", { name: "Export earnings and TDS" });

function pick(name: string) {
  fireEvent.keyDown(trigger(), { key: "Enter" });
  fireEvent.keyDown(screen.getByRole("menuitem", { name }), { key: "Enter" });
}

function answer(ok: boolean, blob = async () => new Blob(["x"])) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 500,
    headers: new Headers({
      "Content-Disposition": 'attachment; filename="e.csv"',
    }),
    blob,
  });
  global.fetch = fetchMock;
  return fetchMock;
}

it.each([
  ["This financial year (2027-28)", "2027-28"],
  ["Last financial year (2026-27)", "2026-27"],
  ["All years", undefined],
])("%s asks for that period and saves the file", async (item, fy) => {
  const fetchMock = answer(true);
  show(true);
  pick(item);
  await waitFor(() => expect(saved).toEqual(["e.csv"]));

  const url = new URL(String(fetchMock.mock.calls[0][0]), "http://test");
  expect(url.pathname).toBe("/api/consultant/earnings/export");
  expect(
    earningsExportQuerySchema.parse(Object.fromEntries(url.searchParams)),
  ).toEqual(fy ? { fy } : {});
  expect(mockToast).not.toHaveBeenCalled();
});

it.each([
  ["is refused", () => answer(false)],
  [
    "breaks off partway",
    () => answer(true, () => Promise.reject(new TypeError("network error"))),
  ],
])("saves nothing and says so when the download %s", async (_how, fail) => {
  fail();
  show(true);
  pick("All years");
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({
      title: "Couldn't download your earnings. Try again.",
      variant: "destructive",
    }),
  );
  expect(saved).toEqual([]);
  await waitFor(() => expect(trigger()).toBeEnabled());
});

it("a viewer who is not the owner sees no export", () => {
  show(false);
  expect(screen.getByText("Tax & TDS — Form 16A (Form 131)")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Export/ })).toBeNull();
});
