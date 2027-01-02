/**
 * The public One-time dialog: a poll that takes the selected time clears the
 * pick and disables the button; "Book now" on a second plan card books that
 * card's plan; a time the request door says is held clears the pick, says so
 * inline and opens the taken list with "Notify me"; checkout's "choose another
 * time" link opens the refused plan's dialog with nothing picked, even over a
 * saved purchase intent.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

let mockMonth: Record<string, unknown[]> = vi.hoisted(() => ({}));
let mockReadAt = vi.hoisted(() => 0);
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("@/lib/scheduling/use-availability-window", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/scheduling/use-availability-window")
  >("@/lib/scheduling/use-availability-window")),
  useAvailabilityMonth: ({ timezone }: { timezone: string | null }) => ({
    data: timezone ? mockMonth : undefined,
    dataUpdatedAt: mockReadAt,
    isPending: !timezone,
    isError: false,
    refetch: vi.fn(),
  }),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
let mockSession: { user: { id: string; role: string } } | null = vi.hoisted(
  () => ({
    user: { id: "buyer-1", role: "learner" },
  }),
);
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: mockSession }),
}));
let mockSearch = vi.hoisted(() => new URLSearchParams());
const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockSearch,
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({
    gstRegistered: false,
    formatBuyerPrice: (value: number) => `₹${value}`,
    noteFor: () => null,
  }),
}));
vi.mock("@/components/booking/NotifyWhenFreeButton", () => ({
  HELD_BY_SOMEONE_ELSE: new Set(["SLOT_TAKEN", "LOCK_CONTENTION"]),
  NotifyWhenFreeButton: ({ onSignIn }: { onSignIn?: () => void }) => (
    <button type="button" onClick={onSignIn}>
      Notify me
    </button>
  ),
}));
// One session-storage slot: a stash overwrites it, a consume reads and clears it.
let mockStoredIntent: unknown = vi.hoisted(() => null);
vi.mock("@/utils/purchase-intent", () => ({
  consumePurchaseIntent: () => {
    const intent = mockStoredIntent;
    mockStoredIntent = null;
    return intent;
  },
  stashPurchaseIntent: (intent: unknown) => {
    mockStoredIntent = intent;
  },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { backupBookHref } from "@/lib/booking/interest/backup-interest-list";
import { chooseAnotherTimeHref } from "@/app/explore/experts/[expertId]/hooks/useChooseAnotherTime";
import ConsultationPricingToggle from "@/app/explore/experts/[expertId]/components/ConsultationPricingToggle";
import type { BookingMode } from "@prisma/client";

const DAY = Date.parse("2026-11-04T00:00:00.000Z");
const HOUR = 3_600_000;

function atoms(booked: number[] = []) {
  return [10, 10.5, 11, 11.5].map((h) => ({
    startsAt: new Date(DAY + h * HOUR).toISOString(),
    endsAt: new Date(DAY + (h + 0.5) * HOUR).toISOString(),
    bookingStatus: booked.includes(h) ? "fully-booked" : "available",
  }));
}

const plan = (id: string, title: string) => ({
  id,
  title,
  description: "",
  pricePaise: 500,
  duration: "30 minutes",
  durationInHours: 0.5,
});

const mockBook = vi.fn();
const mockRefreshSlots = vi.fn();

function Dialog({
  mode = "INSTANT",
  deferSelection = false,
  zone = "UTC",
}: Readonly<{ mode?: BookingMode; deferSelection?: boolean; zone?: string }>) {
  const [selectedPlanId, setSelected] = React.useState("plan-a");
  // The page's selection lives in the URL, which Next applies in a later render.
  const setSelectedPlanId = React.useCallback(
    (planId: string) =>
      deferSelection
        ? setTimeout(() => setSelected(planId), 0)
        : setSelected(planId),
    [deferSelection],
  );
  return (
    <ConsultationPricingToggle
      consultationOptions={[plan("plan-a", "A"), plan("plan-b", "B")]}
      selectedPlanId={selectedPlanId}
      onSelectPlanId={setSelectedPlanId}
      expertDetails={{
        id: "cp-1",
        bookingMode: mode,
        isAcceptingRequests: true,
        consultationPlans: [
          { id: "plan-a", durationInHours: 0.5 },
          { id: "plan-b", durationInHours: 0.5 },
        ],
      }}
      handleConsultationBooking={mockBook}
      onRefreshSlots={mockRefreshSlots}
      displayZone={{
        zone,
        usingDeviceZone: false,
        canSwitch: false,
        toggle: () => undefined,
      }}
    />
  );
}

const fetchMock = vi.fn();
beforeAll(() => {
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  globalThis.crypto.randomUUID ??= () => "00000000-0000-4000-8000-000000000000";
});
beforeEach(() => {
  mockReadAt = 0;
  mockSearch = new URLSearchParams();
  mockSession = { user: { id: "buyer-1", role: "learner" } };
  mockStoredIntent = null;
  mockPush.mockReset();
  window.history.replaceState(null, "", "/");
  mockBook.mockReset();
  mockRefreshSlots.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-02T09:00:00.000Z"));
  mockMonth = { "2026-11-04": atoms() };
  mockToast.mockReset();
  fetchMock.mockReset();
});
afterEach(() => vi.useRealTimers());

const time = (name: RegExp) => screen.getByRole("button", { name });
const bookNow = (index: number) =>
  fireEvent.click(
    screen.getAllByRole("button", { name: /^(Book now|Request to book)$/ })[
      index
    ],
  );
/** The step button that moves from the times to Review; it waits for a pick. */
const continueToReview = () => screen.getByRole("button", { name: "Continue" });

it("clears a pick a poll shows taken and disables the button", () => {
  const { rerender } = render(<Dialog />);
  bookNow(0);
  fireEvent.click(time(/^10:00 am to 10:30 am, free/));
  fireEvent.click(continueToReview());
  expect(
    screen.getByRole("button", { name: "Continue to Checkout" }),
  ).toBeEnabled();
  mockMonth = { "2026-11-04": atoms([10]) };
  act(() => rerender(<Dialog />));
  // The pick is gone, so Review gives way to the times again.
  expect(
    screen.queryByRole("button", { name: "Continue to Checkout" }),
  ).toBeNull();
  expect(continueToReview()).toBeDisabled();
  expect(screen.queryByRole("button", { name: /^10:00 am/ })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Hide taken times" }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("books the second card's plan, and reads a held time as taken", async () => {
  fetchMock.mockResolvedValue({
    ok: false,
    status: 409,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type" ? "application/json" : null,
    },
    json: async () => ({ error: "Taken", code: "SLOT_TAKEN" }),
    text: async () => JSON.stringify({ error: "Taken", code: "SLOT_TAKEN" }),
  });
  render(<Dialog mode="REQUEST" />);
  bookNow(1);
  expect(screen.getByRole("heading", { name: /^Book B$/ })).toBeVisible();
  fireEvent.click(time(/^11:00 am to 11:30 am, free/));
  fireEvent.click(continueToReview());
  fireEvent.click(screen.getByRole("button", { name: "Request this time" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const [, init] = fetchMock.mock.calls[0];
  expect(JSON.parse(init.body).consultationPlanId).toBe("plan-b");
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Hide taken times" }),
    ).toHaveAttribute("aria-expanded", "true"),
  );
  expect(screen.getByRole("status")).toHaveTextContent(/just taken/);
  expect(
    within(screen.getByRole("region", { name: "Times" })).getByRole("listitem"),
  ).toHaveTextContent(/^11:00 am to 11:30 am, taken, someone else/);
  expect(screen.getByText("Notify me")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Request this time" }),
  ).toBeNull();
  expect(continueToReview()).toBeDisabled();
});

it("a sent request is confirmed inside the dialog and the times are read again", async () => {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 201,
    headers: { get: () => "application/json" },
    json: async () => ({ id: "c-1" }),
  });
  render(<Dialog mode="REQUEST" />);
  bookNow(1);
  fireEvent.click(time(/^11:00 am to 11:30 am, free/));
  fireEvent.click(continueToReview());
  fireEvent.click(screen.getByRole("button", { name: "Request this time" }));

  const dialog = screen.getByRole("dialog");
  await waitFor(() =>
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      /Request sent.*4 Nov, 11:00 am – 11:30 am.*You pay only once they confirm/,
    ),
  );
  expect(mockRefreshSlots).toHaveBeenCalledTimes(1);
  expect(
    within(dialog).queryByRole("button", { name: /^11:00 am/ }),
  ).toBeNull();
  expect(screen.queryByRole("list", { name: "Booking progress" })).toBeNull();

  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  // Opened again, the dialog starts over.
  bookNow(1);
  expect(screen.queryByText("Request sent")).toBeNull();
  expect(continueToReview()).toBeDisabled();
});

it("a request over the learner's own webinar asks first, and only their yes sends it again with it", async () => {
  const refusal = {
    error: "You have a seat in a class or webinar during this time.",
    code: "SEAT_CLASH_UNCONFIRMED",
    seat: {
      event: "webinar",
      startsAt: new Date(DAY + 10.5 * HOUR).toISOString(),
    },
  };
  fetchMock
    .mockResolvedValueOnce({
      ok: false,
      status: 409,
      headers: { get: () => "application/json" },
      json: async () => refusal,
      text: async () => JSON.stringify(refusal),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 201,
      headers: { get: () => "application/json" },
      json: async () => ({ id: "c-1" }),
    });
  render(<Dialog mode="REQUEST" />);
  bookNow(1);
  fireEvent.click(time(/^11:00 am to 11:30 am, free/));
  fireEvent.click(continueToReview());
  fireEvent.click(screen.getByRole("button", { name: "Request this time" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "You already have a webinar at 10:30 am. Ask anyway?",
  );
  expect(mockToast).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ask anyway" }));
  expect(await screen.findByText("Request sent")).toBeVisible();
  const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(sent.map((body) => body.acceptSeatClash)).toEqual([undefined, true]);
});

it("checkout's choose-another-time link opens that plan's dialog with nothing picked", () => {
  mockSearch = new URL(
    chooseAnotherTimeHref("cp-1", "plan-b"),
    "https://x.test",
  ).searchParams;
  render(<Dialog />);
  expect(screen.getByRole("heading", { name: /^Book B$/ })).toBeVisible();
  expect(time(/^11:00 am to 11:30 am, free/)).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  expect(continueToReview()).toBeDisabled();
});

/** Checkout's way back names the time it could not sell. */
function openRefusedTime(hour: number) {
  const startsAt = new Date(DAY + 7 * 24 * HOUR + hour * HOUR).toISOString();
  mockSearch = new URL(
    chooseAnotherTimeHref("cp-1", "plan-b", startsAt),
    "https://x.test",
  ).searchParams;
}
const NEXT_WEEK = () => ({
  "2026-11-11": atoms([10]).map((atom) => ({
    ...atom,
    startsAt: new Date(Date.parse(atom.startsAt) + 7 * 24 * HOUR).toISOString(),
    endsAt: new Date(Date.parse(atom.endsAt) + 7 * 24 * HOUR).toISOString(),
  })),
});

it("choose another time reopens on the refused time's day, not on the first free one", () => {
  mockMonth = { "2026-11-04": atoms(), ...NEXT_WEEK() };
  openRefusedTime(10);
  render(<Dialog />);
  expect(screen.getByRole("heading", { name: /11 November/ })).toBeVisible();
  expect(continueToReview()).toBeDisabled();
  // The refused time is in the open list, with its own way to wait.
  expect(
    screen.getByRole("button", { name: "Hide taken times" }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("choose another time ignores a day already gone", () => {
  mockMonth = { "2026-11-04": atoms() };
  mockSearch = new URL(
    chooseAnotherTimeHref("cp-1", "plan-b", "2020-01-01T10:00:00.000Z"),
    "https://x.test",
  ).searchParams;
  render(<Dialog />);
  expect(time(/^11:00 am to 11:30 am, free/)).toBeVisible();
});

it("a time the buyer is busy at says so, and offers no waiting for it", () => {
  mockMonth = {
    "2026-11-04": atoms([10, 11]).map((atom, i) =>
      i === 0 ? { ...atom, viewerBusy: true } : atom,
    ),
  };
  render(<Dialog />);
  bookNow(1);
  fireEvent.click(screen.getByRole("button", { name: /taken times/ }));
  const rows = within(screen.getByRole("dialog")).getAllByRole("listitem");
  const mine = rows.find((row) => /10:00 am to/.test(row.textContent ?? ""));
  const other = rows.find((row) => /11:00 am to/.test(row.textContent ?? ""));
  expect(mine).toHaveTextContent("You are already busy then");
  expect(
    within(mine as HTMLElement).queryByRole("button", { name: "Notify me" }),
  ).toBeNull();
  expect(other).not.toHaveTextContent("already busy");
  expect(
    within(other as HTMLElement).getByRole("button", { name: "Notify me" }),
  ).toBeVisible();
});

const savedIntentForPlanA = () => ({
  expertId: "cp-1",
  consultationPlanId: "plan-a",
  slot: {
    startsAt: new Date(DAY + 11 * HOUR).toISOString(),
    endsAt: new Date(DAY + 11.5 * HOUR).toISOString(),
  },
});

it.each([
  ["signed in on arrival", false],
  ["signed in after the link opened", true],
])(
  "the choose-another-time link outranks a saved purchase intent (%s)",
  (_label, sessionArrivesLate) => {
    mockStoredIntent = savedIntentForPlanA();
    mockSearch = new URL(
      chooseAnotherTimeHref("cp-1", "plan-b"),
      "https://x.test",
    ).searchParams;
    if (sessionArrivesLate) mockSession = null;
    const { rerender } = render(<Dialog />);
    if (sessionArrivesLate) {
      mockSession = { user: { id: "buyer-1", role: "learner" } };
      act(() => rerender(<Dialog />));
    }
    expect(screen.getByRole("heading", { name: /^Book B$/ })).toBeVisible();
    expect(continueToReview()).toBeDisabled();
    expect(mockBook).not.toHaveBeenCalled();
  },
);

/** A signed-out buyer on the recovery link is sent to sign in, then lands on the callback. */
function returnFromSignIn(unmount: () => void, mode: BookingMode) {
  const signIn = new URL(
    String(mockPush.mock.calls.at(-1)?.[0]),
    "https://x.test",
  );
  const callback = new URL(
    signIn.searchParams.get("callbackUrl") ?? "",
    "https://x.test",
  );
  unmount();
  window.history.replaceState(null, "", callback.pathname + callback.search);
  mockSearch = callback.searchParams;
  mockSession = { user: { id: "buyer-1", role: "learner" } };
  render(<Dialog mode={mode} />);
}

function openRecoveryLinkSignedOut() {
  mockStoredIntent = savedIntentForPlanA();
  const href = chooseAnotherTimeHref("cp-1", "plan-b");
  window.history.replaceState(null, "", href);
  mockSearch = new URL(href, "https://x.test").searchParams;
  mockSession = null;
}

it("a time requested from the recovery link survives the sign-in round trip", () => {
  openRecoveryLinkSignedOut();
  const { unmount } = render(<Dialog mode="REQUEST" />);
  fireEvent.click(time(/^10:00 am to 10:30 am, free/));
  fireEvent.click(continueToReview());
  fireEvent.click(screen.getByRole("button", { name: "Request this time" }));
  returnFromSignIn(unmount, "REQUEST");
  expect(screen.getByRole("heading", { name: /^Book B$/ })).toBeVisible();
  expect(time(/^10:00 am to 10:30 am, free/)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

it("a Notify me pressed on the recovery link survives the sign-in round trip", () => {
  mockMonth = { "2026-11-04": atoms([11]) };
  openRecoveryLinkSignedOut();
  const { unmount } = render(<Dialog />);
  fireEvent.click(screen.getByRole("button", { name: /taken time/ }));
  fireEvent.click(screen.getByRole("button", { name: "Notify me" }));
  returnFromSignIn(unmount, "INSTANT");
  expect(screen.getByRole("heading", { name: /^Book B$/ })).toBeVisible();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({
      description: "Press Notify me on the time you wanted.",
    }),
  );
  expect(
    screen.getByRole("button", { name: "Hide taken times" }),
  ).toHaveAttribute("aria-expanded", "true");
});

/** A guest picks 10:00 on plan B, goes to sign-in, then presses the browser's Back. */
function backOutOfSignIn(mode: BookingMode, confirm: string) {
  mockSession = null;
  window.history.replaceState(
    null,
    "",
    "/explore/experts/cp-1?tab=consultation",
  );
  const { unmount } = render(<Dialog mode={mode} />);
  bookNow(1);
  fireEvent.click(time(/^10:00 am to 10:30 am, free/));
  fireEvent.click(continueToReview());
  fireEvent.click(screen.getByRole("button", { name: confirm }));
  unmount();
  mockSearch = new URLSearchParams(window.location.search);
}

it.each([
  ["INSTANT", "Continue to Checkout"],
  ["REQUEST", "Request this time"],
] as const)(
  "browser Back from sign-in reopens the review with the time picked (%s)",
  (mode, confirm) => {
    backOutOfSignIn(mode, confirm);
    render(<Dialog mode={mode} />);
    expect(screen.getByRole("heading", { name: /^Book B$/ })).toBeVisible();
    expect(screen.getByRole("button", { name: confirm })).toBeEnabled();
    expect(screen.getByText(/4 Nov, 10:00 am – 10:30 am/)).toBeVisible();
  },
);

it("browser Back to a time that has gone since says so on the same day", () => {
  backOutOfSignIn("INSTANT", "Continue to Checkout");
  mockMonth = { "2026-11-04": atoms([10]) };
  render(<Dialog />);
  expect(screen.getByRole("status")).toHaveTextContent(/just taken/);
  expect(time(/^11:00 am to 11:30 am, free/)).toBeVisible();
  expect(continueToReview()).toBeDisabled();
});

it("a guest who signs in busy at the picked time is told so, on the same day", () => {
  backOutOfSignIn("INSTANT", "Continue to Checkout");
  mockSession = { user: { id: "buyer-1", role: "learner" } };
  mockMonth = {
    "2026-11-04": atoms([10]).map((atom, i) =>
      i === 0 ? { ...atom, viewerBusy: true } : atom,
    ),
  };
  render(<Dialog />);
  expect(screen.getByRole("status")).toHaveTextContent(
    "You are already busy at that time",
  );
  expect(time(/^11:00 am to 11:30 am, free/)).toBeVisible();
});

it("a guest's request sends the picked time along to sign-in as the way back", () => {
  backOutOfSignIn("REQUEST", "Request this time");
  const signIn = new URL(String(mockPush.mock.calls[0][0]), "https://x.test");
  expect(signIn.searchParams.get("returnTo")).toBe(
    backupBookHref({
      expertProfileId: "cp-1",
      planKind: "CONSULTATION",
      planId: "plan-b",
      windowStart: new Date(DAY + 10 * HOUR).toISOString(),
      windowEnd: new Date(DAY + 10.5 * HOUR).toISOString(),
    }),
  );
});

it("closing the restored dialog takes the time out of the address", () => {
  backOutOfSignIn("INSTANT", "Continue to Checkout");
  render(<Dialog />);
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(window.location.search).toBe("?plan=plan-b");
});

it("a link naming another expert's plan opens no dialog", () => {
  mockSearch = new URL(
    chooseAnotherTimeHref("cp-1", "someone-elses-plan"),
    "https://x.test",
  ).searchParams;
  render(<Dialog />);
  expect(screen.queryByRole("heading", { name: /^Book [AB]$/ })).toBeNull();
});

it("a waitlist notice link opens its plan's dialog on that time, ready for checkout", () => {
  const href = backupBookHref({
    expertProfileId: "cp-1",
    planKind: "CONSULTATION",
    planId: "plan-b",
    windowStart: new Date(DAY + 11 * HOUR).toISOString(),
    windowEnd: new Date(DAY + 11.5 * HOUR).toISOString(),
  });
  mockSearch = new URL(href, "https://x.test").searchParams;
  render(<Dialog />);
  expect(screen.getByRole("heading", { name: /^Book B$/ })).toBeVisible();
  expect(time(/^11:00 am to 11:30 am, free/)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  fireEvent.click(screen.getByRole("button", { name: "Continue to Checkout" }));
  expect(mockBook).toHaveBeenCalledWith(
    "plan-b",
    expect.objectContaining({
      startsAt: new Date(DAY + 11 * HOUR).toISOString(),
      window: expect.objectContaining({ type: "WEEKLY" }),
    }),
  );
});

describe("the booking dialog's steps", () => {
  const currentStep = () =>
    screen
      .getByRole("list", { name: "Booking progress" })
      .querySelector('[aria-current="step"]')?.textContent;

  it("Next and Back move between Date and Time; Continue waits for a picked time", () => {
    render(<Dialog />);
    bookNow(0);
    expect(currentStep()).toMatch(/Date$/);
    expect(continueToReview()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(currentStep()).toMatch(/Time$/);
    expect(continueToReview()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(currentStep()).toMatch(/Date$/);
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("the zone line names the picked time's offset, not today's", () => {
    // New York leaves daylight saving between today and the picked Wednesday.
    vi.setSystemTime(new Date("2026-11-01T05:00:00.000Z"));
    render(<Dialog zone="America/New_York" />);
    bookNow(0);
    const line = screen.getByTestId("zone-switch");
    expect(line).toHaveTextContent("Times shown in EDT (UTC-04:00)");
    fireEvent.click(time(/^5:00 am to 5:30 am, free/));
    expect(line).toHaveTextContent("Times shown in EST (UTC-05:00)");
  });

  it("Review shows the plan, the time in the viewer's zone and the price, then books", () => {
    render(<Dialog />);
    bookNow(1);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(time(/^11:00 am to 11:30 am, free/));
    expect(
      screen.queryByRole("region", { name: "Booking summary" }),
    ).toBeNull();
    fireEvent.click(continueToReview());
    expect(currentStep()).toMatch(/Review$/);
    const summary = screen.getByRole("region", { name: "Booking summary" });
    expect(summary).toHaveTextContent("B");
    expect(summary).toHaveTextContent("₹500");
    expect(summary).toHaveTextContent(/Wed,? 4 Nov, 11:00 am – 11:30 am/);
    expect(summary).toHaveTextContent("Times in UTC");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(currentStep()).toMatch(/Time$/);
    fireEvent.click(continueToReview());
    fireEvent.click(
      screen.getByRole("button", { name: "Continue to Checkout" }),
    );
    expect(mockBook).toHaveBeenCalledWith(
      "plan-b",
      expect.objectContaining({
        startsAt: new Date(DAY + 11 * HOUR).toISOString(),
      }),
    );
  });

  it("closing the dialog starts it over at Date", () => {
    render(<Dialog />);
    bookNow(0);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(currentStep()).toMatch(/Time$/);
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    bookNow(0);
    expect(currentStep()).toMatch(/Date$/);
  });

  it("a time restored after sign-in opens straight on Review", () => {
    mockStoredIntent = savedIntentForPlanA();
    render(<Dialog />);
    expect(currentStep()).toMatch(/Review$/);
    expect(
      screen.getByRole("region", { name: "Booking summary" }),
    ).toHaveTextContent(/11:00 am – 11:30 am/);
    expect(
      screen.getByRole("button", { name: "Continue to Checkout" }),
    ).toBeEnabled();
  });
});

it("a waitlist link keeps its time when the page applies the plan a render later", () => {
  const href = backupBookHref({
    expertProfileId: "cp-1",
    planKind: "CONSULTATION",
    planId: "plan-b",
    windowStart: new Date(DAY + 11 * HOUR).toISOString(),
    windowEnd: new Date(DAY + 11.5 * HOUR).toISOString(),
  });
  mockSearch = new URL(href, "https://x.test").searchParams;
  render(<Dialog deferSelection />);
  act(() => vi.runOnlyPendingTimers());
  expect(
    screen.getByRole("region", { name: "Booking summary" }),
  ).toHaveTextContent(/11:00 am – 11:30 am/);
  fireEvent.click(screen.getByRole("button", { name: "Continue to Checkout" }));
  expect(mockBook).toHaveBeenCalledWith(
    "plan-b",
    expect.objectContaining({
      startsAt: new Date(DAY + 11 * HOUR).toISOString(),
    }),
  );
});

it("a viewer who may not book still switches plans, and is offered no booking", () => {
  mockSession = { user: { id: "staff-1", role: "ADMIN" } };
  render(<Dialog />);
  expect(screen.getByText("Personal account required")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Book now" })).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: /^B/ }));
  expect(screen.getByRole("radio", { name: /^B/ })).toBeChecked();
});
