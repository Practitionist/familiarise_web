/**
 * The class plan page prints every time in one zone: a signed-in viewer's
 * profile zone from the first (server) render, an anonymous viewer's browser
 * zone once mounted, each time labelled.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../fixtures/text-encoding";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { render } from "@testing-library/react";

let mockSessionUser: { id: string; timezone: string } | null = vi.hoisted(
  () => null,
);

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/classes/plan-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: mockSessionUser ? { user: mockSessionUser } : null,
    isPending: false,
  }),
}));
vi.mock("next/image", () => ({
  __esModule: true,
  default: () => null,
}));
vi.mock("framer-motion", () => ({
  motion: {
    div: ({ children }: { children?: React.ReactNode }) => (
      <div>{children}</div>
    ),
  },
}));
vi.mock("@/app/explore/programs/plans/components/PlanDetailBody", () => ({
  PlanDetailBody: () => null,
}));
vi.mock("@/app/explore/programs/plans/components/CoHostList", () => ({
  CoHostList: () => null,
  hasPublicExpertPage: () => false,
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  BuyerPrice: () => <>₹500</>,
  useBuyerPrice: () => ({ formatBuyerPriceLabel: () => "₹500" }),
}));
vi.mock("@/components/booking/GroupSessionDisclosure", () => ({
  GroupSessionDisclosure: () => null,
}));
vi.mock("@/components/booking/NotifyMeButton", () => ({
  NotifyMeButton: () => null,
}));
vi.mock("@/hooks/useRefreshOnViewerChange", () => ({
  useRefreshOnViewerChange: () => undefined,
}));

import { ClassDetails } from "@/app/explore/programs/plans/classes/[classPlanId]/components/ClassDetails";
import type { TClassPlanDetailsData } from "@/app/explore/programs/plans/classes/[classPlanId]/types";

// 05:00 UTC on Fri 11 Dec: Thu 10 Dec, 9:00 PM in Los Angeles; 10:30 AM in Kolkata.
const FIRST = new Date("2026-12-11T05:00:00Z");
const WEEK = 7 * 24 * 60 * 60 * 1000;

const session = (startsAt: Date, i: number) => ({
  id: `occ-${i}`,
  ordinal: i + 1,
  startsAt,
  endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
  isTentative: false,
  completionStatus: "SCHEDULED",
  deletedAt: null,
});

const plan = {
  id: "plan-1",
  title: "System design cohort",
  pricePaise: 50_000,
  durationInMonths: 1,
  sessionsPerWeek: 1,
  totalSessions: 2,
  maxParticipants: 10,
  lateJoinUntilSession: null,
  waitlistEnabled: false,
  imageUrl: null,
  level: "BEGINNER",
  publishedRating: null,
  ratedReviewerCount: 0,
  collaborators: [],
  expertProfile: { id: "cp-1", user: { name: "Coach", image: null } },
  classes: [
    {
      id: "cls-1",
      status: "SCHEDULED",
      maxParticipants: null,
      deletedAt: null,
      schedulingPeriodStartsAt: FIRST,
      appointment: {
        id: "appt-1",
        _count: { participants: 1 },
        occurrences: [session(FIRST, 0), session(new Date(+FIRST + WEEK), 1)],
      },
    },
  ],
} as unknown as TClassPlanDetailsData;

const page = (profileZone: string | null) => (
  <ClassDetails
    plan={plan}
    enrolledAppointmentIds={[]}
    waitingAppointmentIds={[]}
    viewerUserId={mockSessionUser?.id ?? null}
    profileZone={profileZone}
  />
);

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

beforeEach(() => {
  // The browser zone is pinned before the fake clock, which also replaces Intl.
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    timeZone: "Asia/Kolkata",
  } as Intl.ResolvedDateTimeFormatOptions);
  vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockSessionUser = null;
});

it("a signed-in viewer's first render already prints every time in their profile zone", () => {
  mockSessionUser = { id: "u-1", timezone: "America/Los_Angeles" };
  const html = text(renderToStaticMarkup(page("America/Los_Angeles")));
  expect(html).toContain("Starts Thu 10 Dec");
  expect(html).toContain("Times in PST");
  expect(html).toContain("9:00 PM");
  expect(html).not.toContain("10:30 AM");
});

it("after mount the profile zone still wins over the browser's", () => {
  mockSessionUser = { id: "u-1", timezone: "America/Los_Angeles" };
  const { container } = render(page("America/Los_Angeles"));
  const html = text(container.innerHTML);
  expect(html).toContain("Class starts on December 10, 2026 at 9:00 PM PST");
  expect(html).toContain("Starts Thu 10 Dec");
  expect(html).not.toContain("10:30 AM");
});

it("an anonymous viewer reads UTC on the server, then the browser's zone, in every part of the page", () => {
  const server = text(renderToStaticMarkup(page(null)));
  expect(server).toContain("Starts Fri 11 Dec");
  expect(server).toContain("5:00 AM");

  const { container } = render(page(null));
  const html = text(container.innerHTML);
  expect(html).toContain("Class starts on December 11, 2026 at 10:30 AM");
  expect(html).toContain("Times in IST");
  expect(html).not.toContain("5:00 AM");
});

it("puts the one way to register before the host and the course content", () => {
  mockSessionUser = { id: "u-1", timezone: "Asia/Kolkata" };
  const { getAllByRole, getByRole, getByText } = render(page("Asia/Kolkata"));
  // One link: the page has a single decision, not a copy of it.
  const [register, ...others] = getAllByRole("link", { name: /Register Now/ });
  expect(others).toEqual([]);
  expect(register).toHaveAttribute(
    "href",
    "/checkout/plans/class/plan-1?eventId=cls-1",
  );
  for (const later of [
    getByText("Your Instructor"),
    getByRole("heading", { name: "Class Schedule" }),
  ]) {
    expect(
      register.compareDocumentPosition(later) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  }
  expect(getByText(/^2 sessions · 9 seats left/)).toBeTruthy();
  expect(getByRole("link", { name: "See all dates" })).toHaveAttribute(
    "href",
    "#dates",
  );
});

it("names the price to a guest beside the date", () => {
  const { getAllByText, getByText } = render(page(null));
  // The title's, and the registration card's.
  expect(getAllByText("₹500")).toHaveLength(2);
  expect(getByText("Sign in to Register")).toBeTruthy();
});
