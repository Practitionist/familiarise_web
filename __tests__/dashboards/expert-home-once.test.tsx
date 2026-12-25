/**
 * @vitest-environment jsdom
 */

// The expert's Home shows each booking once and each request count once.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const join = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/dashboard/expert/cp_me/home",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../hooks/scheduling/useLazyJoinMeeting", () => ({
  useLazyJoinMeeting: () => join,
}));

import { HomeTab } from "@/app/dashboard/expert/[expertId]/(features)/home/HomeTab";
import { NeedsYouCard } from "@/components/dashboard/NeedsYouCard";
import type { TAppointment } from "@/types/appointment";

// 3:30 pm in Kolkata.
const NOW = new Date("2027-01-12T10:00:00Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

const occurrence = (id: string, from: number, to: number) => ({
  id,
  startsAt: at(from),
  endsAt: at(to),
  isTentative: false,
  completionStatus: "SCHEDULED",
});

const consultation = (id: string, name: string, from: number, to: number) =>
  ({
    id,
    appointmentType: "CONSULTATION",
    occurrences: [occurrence(`occ_${id}`, from, to)],
    consultation: {
      id: `c_${id}`,
      status: "APPROVED",
      consultationPlan: { title: `${name} chat` },
      requestedBy: { user: { name, image: null } },
    },
  }) as unknown as TAppointment;

const mentorship = {
  id: "appt_m",
  appointmentType: "MENTORSHIP",
  occurrences: [
    occurrence("m1", 24 * 60, 24 * 60 + 60),
    occurrence("m2", 8 * 24 * 60, 8 * 24 * 60 + 60),
    occurrence("m3", 15 * 24 * 60, 15 * 24 * 60 + 60),
  ],
  mentorship: {
    id: "m_1",
    status: "APPROVED",
    sessionsTotal: 8,
    sessionsPerWeek: 1,
    sessionsRefunded: 0,
    mentorshipPlan: { title: "PM mentorship" },
    requestedBy: { user: { name: "Neha Kapoor", image: null } },
  },
} as unknown as TAppointment;

const renderHome = (
  appointments: TAppointment[],
  requestsToAnswer = 0,
  extra: Partial<React.ComponentProps<typeof HomeTab>> = {},
) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <HomeTab
        appointments={appointments}
        expertId="cp_me"
        payoutSetup={undefined}
        viewerZone={{ zone: "Asia/Kolkata", own: true }}
        needsYou={{
          requestsToAnswer,
          rescheduleReplies: [],
          owedMakeUps: [],
          missedWebinars: [],
          documentsAwaitingReview: 0,
          collabInvites: 0,
          reviewsToReply: 0,
        }}
        {...extra}
      />
    </QueryClientProvider>,
  );

const nextPanel = () => screen.getByRole("region", { name: "Next session" });
const times = (text: string) =>
  (document.body.textContent ?? "").split(text).length - 1;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  join.mockClear();
});

describe("each booking shows once", () => {
  it("keeps the next session out of Coming up and out of Needs you", () => {
    renderHome([
      consultation("a1", "Aman Verma", 25, 70),
      consultation("a2", "Meera Nair", 48 * 60, 49 * 60),
    ]);
    expect(nextPanel().textContent).toContain("in 25 min");
    expect(nextPanel().textContent).toContain("Today, 3:55 pm");
    expect(nextPanel().textContent).toContain("Join opens at 3:40 pm");
    expect(times("Aman Verma chat")).toBe(1);
    expect(times("Meera Nair chat")).toBe(1);
    expect(times("Session in")).toBe(0);
    expect(
      within(nextPanel()).getByRole("link", { name: "Open booking" }),
    ).toHaveAttribute("href", "/dashboard/expert/cp_me/appointments/a1");
    expect(
      screen.getByRole("link", { name: "Meera Nair chat" }),
    ).toHaveAttribute(
      "href",
      "/dashboard/expert/cp_me/appointments?highlight=single-a2",
    );
  });

  it("shows a session in progress once, with Join", () => {
    renderHome([consultation("a1", "Aman Verma", -10, 35)]);
    expect(nextPanel().textContent).toContain("in progress");
    expect(times("Aman Verma chat")).toBe(1);
    expect(times("Session in progress")).toBe(0);
    fireEvent.click(within(nextPanel()).getByRole("button", { name: "Join" }));
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("lists a recurring mentorship once, at its next session", () => {
    renderHome([consultation("a1", "Aman Verma", 25, 70), mentorship]);
    expect(times("PM mentorship")).toBe(1);
    expect(times("Tomorrow, Wed 13 Jan")).toBe(1);
    expect(times("of 8 sessions")).toBe(1);
  });

  it("shows two sessions at the same time once each, and both can be joined", () => {
    renderHome([
      consultation("a1", "Aman Verma", 5, 50),
      consultation("a2", "Meera Nair", 5, 50),
    ]);
    expect(times("Aman Verma chat")).toBe(1);
    expect(times("Meera Nair chat")).toBe(1);
    expect(screen.getAllByRole("button", { name: /^Join/ })).toHaveLength(2);
  });

  it("shows at most five bookings after the next one", () => {
    renderHome(
      Array.from({ length: 8 }, (_, i) =>
        consultation(`a${i}`, `Learner ${i}`, 60 + i * 60, 90 + i * 60),
      ),
    );
    expect(
      screen.getAllByRole("link", { name: /^Learner \d chat$/ }),
    ).toHaveLength(5);
  });
});

describe("requests show once", () => {
  it("is one row of Needs you, linking to the requests", () => {
    renderHome([], 2);
    expect(times("2 booking requests to answer")).toBe(1);
    expect(
      screen.getByRole("link", {
        name: "Review: 2 booking requests to answer",
      }),
    ).toHaveAttribute("href", "/dashboard/expert/cp_me/requests");
    expect(screen.queryByText("Open Requests")).toBeNull();
  });

  it("leaves personal requests out of the other-dashboards card", () => {
    const personal = {
      organizationId: null,
      label: "Personal",
      href: "/p",
      pendingRequests: 2,
    };
    const { container, rerender } = render(
      <NeedsYouCard summary={{ contexts: [personal], total: 2 }} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <NeedsYouCard
        summary={{
          contexts: [
            personal,
            {
              organizationId: "o1",
              label: "Northwind",
              href: "/o",
              pendingRequests: 1,
            },
          ],
          total: 3,
        }}
      />,
    );
    expect(screen.queryByText("Personal")).toBeNull();
    expect(screen.getByRole("link", { name: "Open Northwind" })).toBeTruthy();
  });
});

describe("a part that could not be read", () => {
  it("hides the figure instead of showing zero, and says the list is incomplete", () => {
    renderHome([], 0, { needsYou: undefined });
    expect(screen.queryByText("Sessions")).toBeNull();
    expect(screen.queryByText("Available")).toBeNull();
    expect(screen.queryByText("Rating")).toBeNull();
    expect(screen.queryByText("Answered in a day")).toBeNull();
    expect(screen.queryByText(/Nothing is waiting/)).toBeNull();
    expect(screen.getByText(/couldn't check everything/)).toBeTruthy();
  });
});
