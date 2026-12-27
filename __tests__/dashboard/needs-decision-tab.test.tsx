import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The Needs decision tab: what its sort headers and pager send parses through
 * the route's schema, its rows name the booking and people, and a row links
 * to its booking's page.
 */

// A URL store that re-renders on writes, standing in for the App Router's
// sync of `history.replaceState` into `useSearchParams`.
const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/appointments",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => {
    const search = React.useSyncExternalStore(
      urlStore.subscribe,
      urlStore.snapshot,
    );
    return React.useMemo(() => new URLSearchParams(search), [search]);
  },
}));
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    listeners.forEach((listener) => listener());
  },
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (url: string, init: RequestInit) => fetch(url, init),
}));

import { z } from "zod";
import { NeedsDecisionTab } from "@/components/dashboard/backoffice/appointments/NeedsDecisionTab";
import { rereadToast } from "@/components/dashboard/backoffice/money/RereadAttendanceDialog";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { NEGATIVE_MONEY_OUTCOMES } from "@/lib/booking/misses";
import {
  needsHumanQuerySchema,
  type NeedsHumanItem,
} from "@/lib/backoffice/needs-human-queue";

const item: NeedsHumanItem = {
  id: "occ-1",
  appointmentId: "apt-1",
  startsAt: "2026-11-01T10:00:00.000Z",
  endsAt: "2026-11-01T11:00:00.000Z",
  outcomeAt: "2026-11-01T12:00:00.000Z",
  completionStatus: "UNVERIFIED",
  outcome: "INCONCLUSIVE",
  lostMinutes: 40,
  endedReason: null,
  aged: true,
  canRereadAttendance: true,
  canConfirm: false,
  reports: [],
  booking: {
    type: "CONSULTATION",
    title: "Career chat",
    expert: { id: "u-expert", name: "Asha", email: "a@x.test" },
    learner: { id: "u-learner", name: null, email: "r@x.test" },
    attendeeLabel: null,
    removed: false,
  },
};

const onePage = async (_url: string) => ({
  ok: true,
  json: async () => ({ items: [item], total: 45, page: 1, pageSize: 20 }),
});
const fetchMock = vi.fn(onePage);

const sentQueries = () =>
  fetchMock.mock.calls.map(([url]) =>
    needsHumanQuerySchema.parse(
      Object.fromEntries(new URL(url, "http://x").searchParams),
    ),
  );

const bookingHref = (id: string) => `/dashboard/admin/appointments/${id}`;

function renderCard(retry?: false) {
  const client =
    retry === false
      ? new QueryClient({ defaultOptions: { queries: { retry: false } } })
      : new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <NeedsDecisionTab bookingHref={bookingHref} />
    </QueryClientProvider>,
  );
}

function postedTo(suffix: string) {
  const call = fetchMock.mock.calls.find(([u]) => u.endsWith(suffix));
  return call as unknown as [string, RequestInit];
}

const waitForPost = (suffix: string) =>
  waitFor(() =>
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith(suffix))).toBe(
      true,
    ),
  );

beforeEach(() => {
  window.history.replaceState(null, "", "/dashboard/admin/appointments");
  fetchMock.mockReset();
  fetchMock.mockImplementation(onePage);
  global.fetch = fetchMock as unknown as typeof fetch;
});

it("sends whitelisted sorts and pages from the URL, names the people and the action, and links the booking", async () => {
  renderCard();

  // The table and its small-screen cards both render the row.
  expect((await screen.findAllByText("Career chat")).length).toBeGreaterThan(0);
  expect(screen.getAllByText("Asha").length).toBeGreaterThan(0);
  expect(screen.getAllByText("r@x.test").length).toBeGreaterThan(0);
  expect(screen.getAllByText("Over 7 days").length).toBeGreaterThan(0);
  expect(
    screen.getAllByRole("button", {
      name: "Set outcome for Career chat, 1 Nov 2026, 3:30 pm IST",
    }).length,
  ).toBeGreaterThan(0);

  fireEvent.click(
    screen.getAllByRole("button", { name: "Outcome · minutes lost" })[0],
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getAllByRole("button", { name: /Next/ })[0]);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  // Page and order live in the URL, so a reload keeps the operator's place.
  expect(window.location.search).toBe("?sort=lostMinutes&page=2");
  // The headers are the only sort control: no second picker beside them.
  expect(screen.queryByRole("combobox", { name: "Sort" })).toBeNull();

  // Longest waiting first until a header is clicked.
  expect(sentQueries()).toEqual([
    { page: 1, sort: { key: "endsAt", dir: "asc" } },
    { page: 1, sort: { key: "lostMinutes", dir: "asc" } },
    { page: 2, sort: { key: "lostMinutes", dir: "asc" } },
  ]);

  expect(
    screen.getAllByRole("link", { name: /Career chat/ })[0],
  ).toHaveAttribute("href", "/dashboard/admin/appointments/apt-1");
});

it("the Set outcome dialog says expert absent on a 1:1 consultation refunds in full now, a completed consultation included", async () => {
  renderCard();
  fireEvent.click(
    (
      await screen.findAllByRole("button", {
        name: /^Set outcome for Career chat/,
      })
    )[0],
  );
  fireEvent.change(await screen.findByLabelText("Outcome"), {
    target: { value: "HOST_ABSENT" },
  });
  expect(
    screen.getByText(
      /On a one-to-one consultation the expert gets a strike and the booking is refunded in full now\..*A consultation that already completed, or whose session was already voided, is not cancelled: the session is voided and the booking is refunded in full now/,
    ),
  ).toBeTruthy();
});

it("takes the error path on a 200 whose body is not a queue page", async () => {
  global.fetch = vi.fn(async function () {
    return {
      ok: true,
      json: async () => ({ items: "nope", total: "many" }),
    };
  }) as unknown as typeof fetch;
  renderCard(false);
  expect(
    (await screen.findAllByRole("button", { name: /retry|try again/i })).length,
  ).toBeGreaterThan(0);
  expect(
    screen.queryByText("No session is waiting on a decision"),
  ).not.toBeInTheDocument();
});

it("re-checking attendance posts a reason the route's schema accepts, and words what the call's record shows", async () => {
  renderCard();
  fireEvent.click(
    (
      await screen.findAllByRole("button", {
        name: "Re-check attendance for Career chat, 1 Nov 2026, 3:30 pm IST",
      })
    )[0],
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "The video provider was down for a day" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Re-check attendance" }));
  await waitForPost("/attendance");
  const [url, init] = postedTo("/attendance");
  expect(url).toBe("/api/admin/sessions/occ-1/attendance");
  expect(init.method).toBe("POST");
  // The route's body: its (empty) shape plus the required reason.
  expect(
    z
      .object({})
      .extend({ reason: opsReasonSchema })
      .strict()
      .parse(JSON.parse(String(init.body))),
  ).toEqual({ reason: "The video provider was down for a day" });

  expect(
    rereadToast({
      result: "settled",
      verdict: { outcome: "HELD", deliveredMinutes: 58, lostMinutes: 2 },
    }),
  ).toBe(
    "The call's attendance record is stored. It reads as Held, 58 minutes delivered; set the outcome to apply it.",
  );
  expect(rereadToast({ result: "unavailable", verdict: null })).toMatch(
    /did not answer/,
  );
  expect(rereadToast({ result: "out-of-time", verdict: null })).toBe(
    "The video provider took too long to answer, so nothing was stored; check again.",
  );
});

it("the confirm door posts the outcome the row shows and a reason the route's schema accepts", async () => {
  const closed: NeedsHumanItem = {
    ...item,
    completionStatus: "COMPLETED",
    outcome: "LEARNER_ABSENT",
    canConfirm: true,
  };
  fetchMock.mockImplementation(async function () {
    return {
      ok: true,
      json: async () => ({ items: [closed], total: 1, page: 1, pageSize: 20 }),
    };
  });
  renderCard();
  fireEvent.click(
    (
      await screen.findAllByRole("button", {
        name: "Confirm outcome for Career chat, 1 Nov 2026, 3:30 pm IST",
      })
    )[0],
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Learner told support they forgot" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm outcome" }));
  await waitForPost("/confirm");
  const [url, init] = postedTo("/confirm");
  expect(url).toBe("/api/admin/sessions/occ-1/confirm");
  expect(init.method).toBe("POST");
  // The route's body: the confirmable outcome plus the required reason.
  expect(
    z
      .object({ outcome: z.enum(NEGATIVE_MONEY_OUTCOMES) })
      .extend({ reason: opsReasonSchema })
      .strict()
      .parse(JSON.parse(String(init.body))),
  ).toEqual({
    outcome: "LEARNER_ABSENT",
    reason: "Learner told support they forgot",
  });
});

it.each([
  [
    "a learner absence",
    { completionStatus: "COMPLETED", outcome: "LEARNER_ABSENT" },
    "The session stays counted as held, with no refund to the learner. Confirming lets the expert's earning for it be released; on a plan, it also stops this verdict holding back the plan's payments.",
  ],
  [
    "a consultation's proposed expert absence",
    { completionStatus: "UNVERIFIED", outcome: "HOST_ABSENT" },
    "Confirming cancels the booking, refunds the learner in full and records a strike for the expert.",
  ],
  [
    "a voided session",
    { completionStatus: "VOIDED", outcome: "CUT_SHORT" },
    "Confirming starts this voided session's 14 days, after which the booking is refunded in full.",
  ],
] as const)(
  "the Confirm dialog names the session and says what confirming %s does",
  async (_label, verdict, effect) => {
    const row: NeedsHumanItem = { ...item, ...verdict, canConfirm: true };
    fetchMock.mockImplementation(async function () {
      return {
        ok: true,
        json: async () => ({ items: [row], total: 1, page: 1, pageSize: 20 }),
      };
    });
    renderCard();
    fireEvent.click(
      (
        await screen.findAllByRole("button", { name: /^Confirm outcome for/ })
      )[0],
    );

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      `${effect} To change the outcome, use Set outcome instead.`,
    );
    // The booking, both people and the session's start in India time, from the row clicked.
    expect(dialog).toHaveTextContent("BookingCareer chat");
    expect(dialog).toHaveTextContent("ExpertAsha");
    expect(dialog).toHaveTextContent("Learnerr@x.test");
    expect(dialog).toHaveTextContent("Session1 Nov 2026, 3:30 pm IST");
  },
);

it("offers no Confirm on a row the reader did not mark confirmable", async () => {
  renderCard();
  expect((await screen.findAllByText("Career chat")).length).toBeGreaterThan(0);
  expect(
    screen.queryByRole("button", { name: /^Confirm outcome for/ }),
  ).not.toBeInTheDocument();
});

it("badges a reported verdict by what the report does, linking each badge to its case", async () => {
  const reported: NeedsHumanItem = {
    ...item,
    completionStatus: "VOIDED",
    outcome: "HOST_ABSENT",
    reports: [
      { caseId: "case-expert", side: "HOST", reason: "provider_attended" },
      { caseId: "case-learner", side: "LEARNER", reason: "provider_no_show" },
    ],
  };
  fetchMock.mockImplementation(async function () {
    return {
      ok: true,
      json: async () => ({
        items: [reported],
        total: 1,
        page: 1,
        pageSize: 20,
      }),
    };
  });
  renderCard();
  const disputed = (await screen.findAllByText("Disputed by the expert"))[0];
  expect(disputed.closest("a")).toHaveAttribute(
    "href",
    "/dashboard/admin/support/c_case-expert",
  );
  expect(screen.getAllByText("Learner agrees")[0].closest("a")).toHaveAttribute(
    "href",
    "/dashboard/admin/support/c_case-learner",
  );
});

it.each([
  ["set", /^Set outcome for/, "Set outcome", "/outcome"],
  ["confirmed", /^Confirm outcome for/, "Confirm outcome", "/confirm"],
])(
  "a class session's void asks for REFUND when it is %s, and says how many paid seats it can refund",
  async (_label, open, submit, suffix) => {
    const row: NeedsHumanItem = {
      ...item,
      booking: { ...item.booking, type: "CLASS" },
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      canConfirm: true,
    };
    fetchMock.mockImplementation(async function (url: string) {
      const answer = () => {
        if (url.endsWith("/occ-1/outcome"))
          return { refundedSeats: 3, reviewSeats: 1 };
        if (url.includes("/occ-1/refund?"))
          return { refundPaise: 300_000, refusal: null };
        return { items: [row], total: 1, page: 1, pageSize: 20 };
      };
      return { ok: true, json: async () => answer() as never };
    });
    renderCard();
    fireEvent.click((await screen.findAllByRole("button", { name: open }))[0]);
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByText(
        /3 paid seats refunded for it, 1 left for a person to decide/,
      ),
    ).toBeInTheDocument();
    fireEvent.change(
      dialog.getByLabelText("Reason (kept in the activity log)"),
      {
        target: { value: "The host never joined" },
      },
    );
    const send = dialog.getByRole("button", { name: submit });
    expect(send).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/to confirm/), {
      target: { value: "REFUND" },
    });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    const posted = () =>
      (fetchMock.mock.calls as unknown as [string, RequestInit?][]).find(
        ([url, init]) => url.endsWith(suffix) && init?.method === "POST",
      );
    await waitFor(() => expect(posted()).toBeDefined());
    expect(JSON.parse(String(posted()?.[1]?.body))).toEqual({
      outcome: "HOST_ABSENT",
      reason: "The host never joined",
      confirm: "REFUND",
    });
  },
);

it("a void on a 1:1 booking acts for one learner, so it asks for no word", async () => {
  renderCard();
  fireEvent.click(
    (await screen.findAllByRole("button", { name: /^Set outcome for/ }))[0],
  );
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Outcome"), {
    target: { value: "HOST_ABSENT" },
  });
  expect(dialog.queryByLabelText(/to confirm/)).toBeNull();
});
