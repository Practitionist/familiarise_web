/**
 * @vitest-environment jsdom
 */

// The learner's Home shows each booking and each thing to pay once.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const join = vi.hoisted(() => vi.fn(async () => true));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/dashboard/learner/ce_me/home",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../hooks/scheduling/useLazyJoinMeeting", () => ({
  useLazyJoinMeeting: () => join,
}));

import HomeTab from "@/app/dashboard/learner/[learnerId]/(features)/home/HomeTab";
import type { PendingPayment } from "@/app/dashboard/learner/[learnerId]/(features)/home/PendingPaymentsWidget";
import type { TLearnerEventsResponse } from "@/types/learner-events";

// 3:30 pm in Kolkata.
const NOW = new Date("2027-01-12T10:00:00Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const BASE = "/dashboard/learner/ce_me";

type Meeting = { id: string; endedAt: Date | null; endedReason: string | null };

const occurrence = (
  id: string,
  from: number,
  meeting: Meeting | null = null,
) => ({
  id,
  startsAt: at(from),
  endsAt: at(from + 45),
  isTentative: false,
  completionStatus: "SCHEDULED",
  meeting,
});

// The processor reads only these fields; the Prisma payload types are wider.
function consultation(
  id: string,
  title: string,
  from: number,
  over: {
    status?: string;
    payUrl?: string;
    meeting?: Meeting;
    more?: ReturnType<typeof occurrence>[];
  } = {},
) {
  return {
    id: `c_${id}`,
    status: over.status ?? "APPROVED",
    pendingPaymentUrl: over.payUrl ?? null,
    consultationPlan: {
      title,
      expertProfile: { user: { name: "Riya Menon", image: null } },
    },
    appointment: {
      id,
      organizationId: null,
      payments: [],
      occurrences: [
        occurrence(`occ_${id}`, from, over.meeting ?? null),
        ...(over.more ?? []),
      ],
    },
  } as unknown as TLearnerEventsResponse["consultations"][number];
}

const mentorship = {
  id: "m_1",
  status: "APPROVED",
  sessionsTotal: 8,
  sessionsPerWeek: 1,
  sessionsRefunded: 0,
  mentorshipPlan: {
    title: "PM mentorship",
    expertProfile: { user: { name: "Riya Menon", image: null } },
  },
  appointment: {
    id: "appt_m",
    organizationId: null,
    payments: [],
    occurrences: [occurrence("m1", 24 * 60)],
  },
} as unknown as TLearnerEventsResponse["mentorships"][number];

const webinarSeat = {
  id: "w_1",
  status: "SCHEDULED",
  webinarPlan: {
    title: "Hiring webinar",
    expertProfile: { user: { name: "Dev Rao", image: null } },
    collaborators: [],
  },
  appointment: {
    id: "appt_w",
    organizationId: null,
    payments: [
      {
        id: "pay_seat",
        paymentStatus: "PENDING",
        createdAt: NOW,
        expiresAt: at(30),
        legs: [],
      },
    ],
    participants: [{ status: "HELD", updatedAt: NOW }],
    occurrences: [occurrence("occ_w", 24 * 60)],
  },
} as unknown as TLearnerEventsResponse["webinars"][number];

const pending = (over: Partial<PendingPayment>): PendingPayment => ({
  id: "c_a9",
  type: "consultation",
  title: "Design mock",
  expertName: "Sana Iqbal",
  amountPaise: 200_000,
  currency: "INR",
  paymentUrl: "/pay/pay_9",
  approvedAt: at(-60).toISOString(),
  expiresAt: at(330).toISOString(),
  isExpiringSoon: false,
  source: "approval_pending",
  appointmentId: "a9",
  ...over,
});

interface Scene {
  consultations?: TLearnerEventsResponse["consultations"];
  mentorships?: TLearnerEventsResponse["mentorships"];
  webinars?: TLearnerEventsResponse["webinars"];
  pendingPayments?: PendingPayment[];
}

function renderHome(scene: Scene = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["pending-payments", "ce_me"], {
    pendingPayments: scene.pendingPayments ?? [],
    lapsedPayLinks: [
      {
        id: "old",
        type: "consultation",
        title: "Portfolio review",
        expertName: "Leela Bose",
        expiredAt: at(-2 * 24 * 60).toISOString(),
        requestAgainHref: "/explore/experts/cp_leela",
      },
    ].slice(0, scene.pendingPayments ? 1 : 0),
    failedRefunds: [],
  });
  return render(
    <QueryClientProvider client={client}>
      <HomeTab
        learner={{ userId: "u_me", name: "Aman Verma", image: null }}
        viewerOwnsProfile
        learnerId="ce_me"
        viewerZone={{ zone: "Asia/Kolkata", own: true }}
        eventsData={{
          consultations: scene.consultations ?? [],
          mentorships: scene.mentorships ?? [],
          webinars: scene.webinars ?? [],
          classes: [],
          trials: [],
        }}
      />
    </QueryClientProvider>,
  );
}

const nextPanel = () => screen.getByRole("region", { name: "Next session" });
const times = (text: string) =>
  (document.body.textContent ?? "").split(text).length - 1;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  global.fetch = vi.fn(() => new Promise<Response>(() => {}));
});
afterEach(() => {
  vi.useRealTimers();
  join.mockClear();
});

describe("each booking and request shows once", () => {
  it("keeps the next session out of Coming up and counts down in minutes", () => {
    renderHome({
      consultations: [
        consultation("a1", "Career chat", 25),
        consultation("a2", "Resume review", 48 * 60),
      ],
    });
    expect(nextPanel().textContent).toContain("in 25 min");
    expect(nextPanel().textContent).toContain("Today, 3:55 pm");
    expect(nextPanel().textContent).toContain("Join opens at 3:40 pm");
    expect(times("Career chat")).toBe(1);
    expect(times("Resume review")).toBe(1);
    expect(times("Session in")).toBe(0);
    expect(
      within(nextPanel()).getByRole("link", { name: "Open booking" }),
    ).toHaveAttribute("href", `${BASE}/appointments/a1`);
    expect(screen.getByRole("link", { name: "Resume review" })).toHaveAttribute(
      "href",
      `${BASE}/appointments/a2`,
    );
  });

  it("says how many of a mentorship's sessions are done, never booked", () => {
    renderHome({ mentorships: [mentorship] });
    expect(nextPanel().textContent).toContain("0 of 8 sessions done");
  });

  it("joins the session under way from the black panel", async () => {
    renderHome({ consultations: [consultation("a1", "Career chat", -10)] });
    expect(nextPanel().textContent).toContain("in progress");
    await act(async () => {
      fireEvent.click(
        within(nextPanel()).getByRole("button", { name: "Join" }),
      );
    });
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("drops a session whose call the host ended", () => {
    renderHome({
      consultations: [
        consultation("a1", "Career chat", -30, {
          meeting: { id: "m", endedAt: at(-1), endedReason: "CALL_ENDED" },
        }),
      ],
    });
    expect(screen.queryByRole("region", { name: "Next session" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Join/ })).toBeNull();
  });

  it("joins the following session when the host ended the one before it early", async () => {
    renderHome({
      consultations: [
        consultation("a1", "Career chat", -30, {
          meeting: { id: "m", endedAt: at(-1), endedReason: "CALL_ENDED" },
          more: [occurrence("occ_next", 5)],
        }),
      ],
    });
    expect(nextPanel().textContent).toContain("in 5 min");
    expect(nextPanel().textContent).not.toContain("Join opens");
    await act(async () => {
      fireEvent.click(
        within(nextPanel()).getByRole("button", { name: "Join" }),
      );
    });
    expect(join).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "occ_next" }),
    );
  });

  it("names the day a session ends on when it runs past midnight", () => {
    // 11:30 pm in Kolkata, for 45 minutes.
    renderHome({ consultations: [consultation("a1", "Career chat", 480)] });
    expect(nextPanel().textContent).toContain("until 12:15 am (Wed 13 Jan)");
  });

  it("lists an approved, unpaid request only under Needs you, with its pay link and time left", () => {
    renderHome({
      consultations: [
        consultation("a9", "Design mock", 24 * 60, {
          status: "APPROVED_PENDING_PAYMENT",
          payUrl: "https://rzp.io/l/x",
        }),
      ],
      pendingPayments: [pending({})],
    });
    expect(times("Design mock")).toBe(1);
    expect(screen.queryByRole("region", { name: "Next session" })).toBeNull();
    expect(
      screen.getByText("Pay ₹2,000.00 to keep your time"),
    ).toBeInTheDocument();
    expect(times("pay by today, 9:00 pm")).toBe(1);
    expect(
      screen.getByRole("link", {
        name: "Pay: Pay ₹2,000.00 to keep your time",
      }),
    ).toHaveAttribute("href", "/pay/pay_9");
    expect(
      screen.getByRole("link", {
        name: "Cancel or check a payment in Billing",
      }),
    ).toHaveAttribute("href", `${BASE}/payments?tab=needs-you`);
  });

  it("matches a held seat's gateway order to the seat, and words a lapsed link", () => {
    renderHome({
      webinars: [webinarSeat],
      pendingPayments: [
        pending({
          id: "pay_seat",
          type: "webinar",
          title: "Hiring webinar",
          expertName: "Dev Rao",
          source: "gateway_pending",
          paymentUrl: "",
          appointmentId: undefined,
          expiresAt: at(30).toISOString(),
        }),
      ],
    });
    expect(times("Hiring webinar")).toBe(1);
    expect(
      screen.getByText("₹2,000.00 is waiting for payment"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Your payment link for Leela Bose expired on 10 Jan 2027",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /^Request again/ }),
    ).toHaveAttribute("href", "/explore/experts/cp_leela");
  });

  it("keeps an unpaid seat payable when the payments read lists nothing", () => {
    renderHome({ webinars: [webinarSeat] });
    expect(times("Hiring webinar")).toBe(1);
    expect(
      screen.getByRole("link", { name: "Pay now: Hiring webinar" }),
    ).toHaveAttribute("href", "/checkout/pay/pay_seat");
  });
});

describe("an empty account", () => {
  it("does not say nothing waits before every read has answered", () => {
    renderHome();
    expect(screen.getByText("Checking…")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is waiting/)).toBeNull();
  });

  it("points to the experts", () => {
    renderHome();
    expect(screen.queryByRole("region", { name: "Next session" })).toBeNull();
    expect(screen.getByText("No upcoming sessions")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Find experts" })).toHaveAttribute(
      "href",
      "/explore/experts",
    );
    expect(screen.queryByText("My alerts")).toBeNull();
  });
});
