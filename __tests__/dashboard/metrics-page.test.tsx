/**
 * The Metrics page. Every figure follows the period in the URL; a rate is shown
 * with what it counted ("92% (184 of 200)"), a median in words; a period with no
 * cases says so instead of a percentage; and the self-serve block and the
 * per-person table render only when the API sends them.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/metrics",
  useSearchParams: () => {
    const search = useSyncExternalStore(
      (notify) => {
        window.addEventListener("popstate", notify);
        return () => window.removeEventListener("popstate", notify);
      },
      () => window.location.search,
    );
    return new URLSearchParams(search);
  },
}));
vi.mock("../../lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  },
}));
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));

vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({ basePath: "/dashboard/staff" }),
  }),
);

import SupportFiguresClient from "../../app/dashboard/(backoffice)/[tree]/support/figures/SupportFiguresClient";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const teamFigures = {
  period: {
    days: 7,
    from: "2026-04-09T18:30:00.000Z",
    to: "2026-04-16T18:30:00.000Z",
  },
  opened: 210,
  resolved: 188,
  firstReply: {
    met: 184,
    judged: 200,
    stillWithinTarget: 7,
    notJudged: 3,
    staffOpened: 0,
    replied: 196,
    medianMs: HOUR + 40 * MINUTE,
  },
  resolution: { met: 160, judged: 188, notJudged: 0, medianMs: 19 * HOUR },
  reopened: { within7Days: 8, resolutions: 196 },
  capped: false,
  selfServe: null,
  byPerson: null,
};

const adminFigures = {
  ...teamFigures,
  selfServe: {
    solved: 30,
    flows: 40,
    passedToStaff: 10,
    cameBack: 3,
    people: 24,
  },
  byPerson: [
    {
      operator: { id: "op-a", name: "Ravi Kumar", email: "ravi@example.test" },
      resolved: 61,
      replied: 58,
      medianFirstReplyMs: HOUR + 10 * MINUTE,
    },
    { operator: null, resolved: 4, replied: 0, medianFirstReplyMs: null },
  ],
};

const emptyFigures = {
  ...teamFigures,
  opened: 0,
  resolved: 0,
  firstReply: {
    met: 0,
    judged: 0,
    stillWithinTarget: 0,
    notJudged: 0,
    staffOpened: 0,
    replied: 0,
    medianMs: null,
  },
  resolution: { met: 0, judged: 0, notJudged: 0, medianMs: null },
  reopened: { within7Days: 0, resolutions: 0 },
  selfServe: { solved: 0, flows: 0, passedToStaff: 0, cameBack: 0, people: 0 },
  byPerson: [],
};

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const requested = () => mockFetch.mock.calls.map(([url]) => String(url));

function renderPage(body: unknown, search = "") {
  window.history.replaceState(null, "", `/dashboard/admin/metrics${search}`);
  mockFetch.mockImplementation(async function () {
    return {
      ok: true,
      status: 200,
      json: async () => body,
    };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <SupportFiguresClient />
    </QueryClientProvider>,
  );
}

const tile = (label: string) => {
  const node = screen.getByText(label).closest("div.rounded-xl");
  if (!(node instanceof HTMLElement)) throw new Error(`No tile for ${label}`);
  return within(node);
};

beforeAll(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
beforeEach(() => mockFetch.mockReset());
afterEach(() => {
  global.fetch = originalFetch;
});

it("shows each rate with what it counted, and medians in words", async () => {
  renderPage(teamFigures);
  expect(await screen.findByText("92% (184 of 200)")).toBeInTheDocument();
  expect(
    tile("First reply within target").getByText(
      "Of the cases opened in this period · 7 still within target · 3 not judged",
    ),
  ).toBeInTheDocument();
  expect(
    tile("Resolved within target").getByText("85% (160 of 188)"),
  ).toBeInTheDocument();
  expect(
    tile("Median first reply").getByText("1 h 40 min"),
  ).toBeInTheDocument();
  expect(tile("Median time to resolve").getByText("19 h")).toBeInTheDocument();
  expect(
    tile("Reopened within 7 days").getByText("4% (8 of 196)"),
  ).toBeInTheDocument();
  expect(tile("Cases opened").getByText("210")).toBeInTheDocument();
  expect(tile("Cases resolved").getByText("188")).toBeInTheDocument();
});

it("says how many cases staff opened are left out of first reply, only when there are some", async () => {
  renderPage({
    ...teamFigures,
    firstReply: { ...teamFigures.firstReply, staffOpened: 12 },
  });
  await screen.findByText("92% (184 of 200)");
  expect(
    tile("First reply within target").getByText(
      "12 cases opened by staff are not counted here.",
    ),
  ).toBeInTheDocument();
});

it("says it in the singular for one case", async () => {
  renderPage({
    ...teamFigures,
    firstReply: { ...teamFigures.firstReply, staffOpened: 1 },
  });
  await screen.findByText("92% (184 of 200)");
  expect(
    tile("First reply within target").getByText(
      "1 case opened by staff is not counted here.",
    ),
  ).toBeInTheDocument();
});

it("does not mention cases opened by staff when none were", async () => {
  renderPage(teamFigures);
  await screen.findByText("92% (184 of 200)");
  expect(document.body.textContent).not.toMatch(/opened by staff/);
});

it("shows team figures only when the API sends no per-person rows or self-serve figures", async () => {
  renderPage(teamFigures);
  await screen.findByText("92% (184 of 200)");
  expect(screen.queryByText("By current assignee")).not.toBeInTheDocument();
  expect(screen.queryByText("Self-serve help")).not.toBeInTheDocument();
  expect(requested()).toEqual(["/api/staff/metrics?days=7"]);
});

it("shows the self-serve figures and the per-person table when the API sends them", async () => {
  renderPage(adminFigures);
  expect(await screen.findByText("Self-serve help")).toBeInTheDocument();
  expect(
    tile("Solved without staff").getByText("75% (30 of 40)"),
  ).toBeInTheDocument();
  expect(tile("Passed to staff").getByText("10")).toBeInTheDocument();
  expect(
    tile("Came back within 7 days").getByText("13% (3 of 24)"),
  ).toBeInTheDocument();

  // The table says whom it credits: the person a case is assigned to now.
  expect(
    screen.getByRole("heading", { name: "By current assignee" }),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      "Each case is counted under the person it is assigned to now.",
    ),
  ).toBeInTheDocument();

  const ravi = screen.getByRole("row", { name: /Ravi Kumar/ });
  expect(within(ravi).getByText("61")).toBeInTheDocument();
  expect(within(ravi).getByText("1 h 10 min")).toBeInTheDocument();
  const unassigned = screen.getByRole("row", { name: /Unassigned/ });
  expect(within(unassigned).getByText("4")).toBeInTheDocument();
  expect(within(unassigned).getByText("—")).toBeInTheDocument();
});

it("says a period has no cases instead of printing a percentage", async () => {
  renderPage(emptyFigures);
  expect(
    (await screen.findAllByText("No cases in this period.")).length,
  ).toBeGreaterThan(0);
  expect(screen.getByText("No help flows in this period.")).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/\d%|NaN/);
});

it("prints a dash, not 0%, for a rate that judged nothing while other figures have cases", async () => {
  renderPage({
    ...teamFigures,
    opened: 2,
    firstReply: {
      met: 0,
      judged: 0,
      stillWithinTarget: 2,
      notJudged: 0,
      staffOpened: 0,
      replied: 0,
      medianMs: null,
    },
  });
  await screen.findByText("First reply within target");
  expect(tile("First reply within target").getByText("—")).toBeInTheDocument();
  expect(tile("Median first reply").getByText("—")).toBeInTheDocument();
});

it("reads the period from the URL and asks the API for it", async () => {
  renderPage(teamFigures, "?days=90");
  await screen.findByText("92% (184 of 200)");
  expect(requested()).toEqual(["/api/staff/metrics?days=90"]);
  expect(screen.getByRole("combobox", { name: "Period" })).toHaveTextContent(
    "Last 90 days",
  );
});

it("falls back to 7 days for a period the page does not offer", async () => {
  renderPage(teamFigures, "?days=12");
  await screen.findByText("92% (184 of 200)");
  expect(requested()).toEqual(["/api/staff/metrics?days=7"]);
});

it("writes a chosen period to the URL and reads every figure again for it", async () => {
  renderPage(teamFigures);
  await screen.findByText("92% (184 of 200)");
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Period" }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("option", { name: "Last 30 days" }));
  await waitFor(() =>
    expect(requested()).toEqual([
      "/api/staff/metrics?days=7",
      "/api/staff/metrics?days=30",
    ]),
  );
  expect(window.location.search).toBe("?days=30");
});

it("has none of the removed tiles", async () => {
  renderPage(adminFigures);
  await screen.findByText("92% (184 of 200)");
  for (const removed of [
    /staff members/i,
    /total appointments/i,
    /total sessions/i,
    /users helped/i,
    /active users/i,
    /revenue/i,
    /statutory/i,
    /SLA/,
  ]) {
    expect(document.body.textContent).not.toMatch(removed);
  }
});

it("offers a retry when the figures fail to load", async () => {
  window.history.replaceState(null, "", "/dashboard/admin/metrics");
  mockFetch.mockImplementation(async function () {
    return { ok: false, status: 500 };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <SupportFiguresClient />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("These figures could not be loaded"),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
});
