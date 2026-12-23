/**
 * @vitest-environment node
 */

/**
 * The schedule buttons beside a booking's sessions on the expert's booking
 * page: a class's "Move upcoming sessions" only once a seat is sold and a
 * session can still move.
 */

import { beforeEach, describe, expect, it } from "vitest";
import "../fixtures/detail-page-mocks.vt";
import { detailWorld } from "../fixtures/detail-page-modules.vt";

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import type {
  AppointmentActionAdapter,
  OverflowItem,
} from "@/lib/appointments/adapter";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";

const NOW = Date.now();
const HOUR = 3_600_000;
let overflowItems: OverflowItem[] = [];

const user = (id: string, name: string) => ({ id, name, image: null });

/** Ethan's published class; `hoursOut` are its confirmed sessions, `buyers` its live seats. */
function classDetail(over: {
  hoursOut: number[];
  buyers: number;
}): TAppointmentDetail {
  return {
    rosterVisible: true,
    paymentsVisible: true,
    appointment: {
      id: "appt-1",
      appointmentType: "CLASS",
      organizationId: null,
      organization: null,
      deletedAt: null,
      consultation: null,
      mentorship: null,
      webinar: null,
      trial: null,
      classId: "class-1",
      class: {
        id: "class-1",
        status: "SCHEDULED",
        schedulingTimezone: "Asia/Kolkata",
        classPlan: {
          id: "plan-1",
          title: "System design cohort",
          pricePaise: 800_000,
          priceCurrency: "INR",
          totalSessions: 8,
          sessionsPerWeek: 2,
          expertProfileId: "cp-1",
          expertProfile: {
            id: "cp-1",
            userId: "u-ethan",
            user: user("u-ethan", "Ethan"),
          },
          collaborators: [],
        },
      },
      payments: [],
      rescheduleRequests: [],
      occurrences: over.hoursOut.map((hours, i) => ({
        id: `occ-${i}`,
        appointmentId: "appt-1",
        ordinal: i + 1,
        startsAt: new Date(NOW + hours * HOUR),
        endsAt: new Date(NOW + (hours + 1) * HOUR),
        isTentative: false,
        completionStatus: "SCHEDULED",
        deletedAt: null,
        meeting: null,
      })),
      participants: [
        {
          userId: "u-ethan",
          role: "EXPERT",
          status: "CONFIRMED",
          user: user("u-ethan", "Ethan"),
        },
        ...Array.from({ length: over.buyers }, (_, i) => ({
          userId: `u-buyer-${i}`,
          role: "LEARNER",
          status: "CONFIRMED",
          user: user(`u-buyer-${i}`, `Buyer ${i}`),
        })),
      ],
      statusHistory: [],
    },
  } as unknown as TAppointmentDetail;
}

const adapter: AppointmentActionAdapter = {
  role: "consultant",
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => overflowItems,
  renderDialogs: () => null,
};

/** The page as Ethan, the plan's own expert, reads `detail`. */
function page(detail: TAppointmentDetail) {
  detailWorld.detail = detail;
  detailWorld.viewerId = "u-ethan";
  return renderToStaticMarkup(
    <AppointmentDetailClient
      appointmentId="appt-1"
      role="consultant"
      adapter={adapter}
      backHref="/back"
      resourceHrefs={{
        documents: "/back/appt-1/documents",
        recordings: "/back/appt-1/recordings",
      }}
      supportRequestsBase="/support/requests"
      consultantId="cp-1"
      operatorView={false}
    />,
  );
}

beforeEach(() => {
  overflowItems = [];
});

describe("a class's Move upcoming sessions", () => {
  const SERIES_MOVE = "Move upcoming sessions";

  it("shows on a sold class with a session at least 24 hours away", () => {
    expect(page(classDetail({ hoursOut: [5, 72], buyers: 2 }))).toContain(
      SERIES_MOVE,
    );
  });

  it("is absent while nobody has bought: the host re-plans with Timings", () => {
    expect(page(classDetail({ hoursOut: [72, 240], buyers: 0 }))).not.toContain(
      SERIES_MOVE,
    );
  });

  it("is absent once every remaining session is inside 24 hours", () => {
    expect(page(classDetail({ hoursOut: [5, 20], buyers: 2 }))).not.toContain(
      SERIES_MOVE,
    );
  });
});

/** Rachel's paid plan with Ethan: two sessions a week, eight sold, `hoursOut` placed. */
function mentorshipDetail(
  sessions: Array<{ hoursOut: number; status: string }>,
): TAppointmentDetail {
  return {
    rosterVisible: true,
    paymentsVisible: true,
    appointment: {
      id: "appt-1",
      appointmentType: "MENTORSHIP",
      organizationId: null,
      organization: null,
      deletedAt: null,
      consultation: null,
      webinar: null,
      class: null,
      trial: null,
      mentorshipId: "sub-1",
      mentorship: {
        id: "sub-1",
        status: "APPROVED",
        requestedAt: new Date(NOW - 30 * HOUR),
        bookingSource: "DIRECT_CHECKOUT",
        pendingPaymentUrl: null,
        schedulingPeriodStartsAt: new Date(NOW - 26 * HOUR),
        schedulingTimezone: "Asia/Kolkata",
        planEndsAt: new Date(NOW + 27 * 24 * HOUR),
        sessionsTotal: 8,
        sessionsPerWeek: 2,
        sessionsRefunded: 0,
        mentorshipPlan: {
          id: "plan-1",
          title: "Mentorship",
          pricePaise: 800_000,
          priceCurrency: "INR",
          totalSessions: 8,
          sessionsPerWeek: 2,
          durationInMonths: 1,
          expertProfile: {
            id: "cp-1",
            userId: "u-ethan",
            user: user("u-ethan", "Ethan"),
          },
        },
        requestedBy: {
          id: "ce-1",
          userId: "u-rachel",
          user: user("u-rachel", "Rachel Anderson"),
        },
      },
      payments: [
        {
          id: "pay-1",
          userId: "u-rachel",
          amountPaise: 800_000,
          taxAmountPaise: 0,
          currency: "INR",
          paymentStatus: "SUCCEEDED",
          paymentMethod: "CARD",
          paymentGateway: "RAZORPAY",
          receiptUrl: null,
          createdAt: new Date(NOW - 28 * HOUR),
          capturedAt: new Date(NOW - 28 * HOUR),
          expiresAt: null,
          organizationId: null,
          consumerInvoice: null,
          legs: [],
          refunds: [],
          disputes: [],
          childPayments: [],
        },
      ],
      rescheduleRequests: [],
      occurrences: sessions.map((s, i) => ({
        id: `occ-${i}`,
        appointmentId: "appt-1",
        ordinal: i + 1,
        startsAt: new Date(NOW + s.hoursOut * HOUR),
        endsAt: new Date(NOW + (s.hoursOut + 1) * HOUR),
        isTentative: false,
        completionStatus: s.status,
        deletedAt: null,
        meeting: null,
      })),
      participants: [],
      statusHistory: [],
    },
  } as unknown as TAppointmentDetail;
}

describe("a mentorship's Schedule remaining sessions", () => {
  const PLACE_REST = "Schedule remaining sessions";
  const item: OverflowItem = {
    key: "place-remaining",
    label: PLACE_REST,
    href: "/allocate",
    onClick: () => undefined,
  };

  it("sits with the sessions while one is upcoming, and the booking still reads Confirmed", () => {
    overflowItems = [item];
    const html = page(
      mentorshipDetail([{ hoursOut: 20, status: "SCHEDULED" }]),
    );
    expect(html).toContain("Confirmed");
    expect(html).not.toContain("Awaiting scheduling");
    // Once, beside the sessions: never in the Manage booking row at the foot of the page.
    expect(html.split(PLACE_REST)).toHaveLength(2);
    expect(html.split('aria-label="Manage booking"')[0]).toContain(PLACE_REST);
  });

  it("gives way to the banner's own Schedule the next N once nothing is upcoming", () => {
    overflowItems = [item];
    const html = page(
      mentorshipDetail([{ hoursOut: -20, status: "COMPLETED" }]),
    );
    expect(html).toContain("Schedule the next 1");
    expect(html).not.toContain(PLACE_REST);
  });
});

describe("the numbers on a booking's session rows", () => {
  const rowNumbers = (html: string) =>
    [...html.matchAll(/>Session (\d+)/g)].map((match) => Number(match[1]));

  it("are a class's stored numbers, listed by date", () => {
    // Session 1 was moved after session 2.
    const html = page(classDetail({ hoursOut: [72, 30], buyers: 1 }));
    expect(rowNumbers(html)).toEqual([2, 1]);
  });

  it("stay a mentorship's place by date, whatever its stored numbers", () => {
    const html = page(
      mentorshipDetail([
        { hoursOut: 72, status: "SCHEDULED" },
        { hoursOut: 30, status: "SCHEDULED" },
      ]),
    );
    expect(rowNumbers(html)).toEqual([1, 2]);
  });
});

describe("an action that leads to another page", () => {
  const upcoming = () =>
    page(mentorshipDetail([{ hoursOut: 20, status: "SCHEDULED" }]));
  const link = (href: string, label: string) =>
    new RegExp(`<a [^>]*href="${href}"[^>]*>${label}</a>`);

  it("is a link beside the sessions, so it opens in a new tab and its address can be copied", () => {
    overflowItems = [
      {
        key: "place-remaining",
        label: "Schedule remaining sessions",
        href: "/allocate",
        onClick: () => undefined,
      },
    ];
    const html = upcoming();
    expect(html).toMatch(link("/allocate", "Schedule remaining sessions"));
    expect(html).not.toMatch(/<button[^>]*>Schedule remaining sessions/);
  });

  it("is a link in the Manage booking row too", () => {
    overflowItems = [
      {
        key: "ops-hint",
        label: "Ops panel",
        href: "/dashboard/staff/appointments/appt-1",
        onClick: () => undefined,
      },
    ];
    expect(upcoming()).toMatch(
      link("/dashboard/staff/appointments/appt-1", "Ops panel"),
    );
  });

  it("stays a button when it opens a dialog, or is disabled", () => {
    overflowItems = [
      { key: "retime", label: "Move to a new date", onClick: () => undefined },
      {
        key: "new-time",
        label: "Place a new time",
        href: "/allocate",
        disabled: true,
        onClick: () => undefined,
      },
    ];
    const html = upcoming();
    expect(html).toMatch(/<button[^>]*>Move to a new date<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Place a new time/);
    expect(html).not.toMatch(/<a [^>]*>Place a new time/);
  });
});
