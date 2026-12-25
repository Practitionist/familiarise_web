/**
 * @vitest-environment node
 */

/**
 * #1675 / #1586 P1-J07/J08 / #1527 W2 — one rendering pin per role page. The
 * expert's REQUESTED page offers Approve/Decline in the needs-you slot,
 * never says "awaiting payment" on a session row, and draws no progress bar;
 * the learner's AWAITING_PAYMENT page offers "Pay ₹X" with a countdown.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@tanstack/react-query", () => ({
  // The page's own read by its key; the review form's; no session was moved.
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => ({
    data:
      queryKey[0] === "appointment-detail"
        ? currentDetail
        : queryKey[0] === "reviewable-session"
          ? currentReviewable
          : // Not read yet unless a test sets it, so the page shows no extra sessions.
            queryKey[0] === "extra-sessions"
            ? currentExtras
            : [],
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: { id: viewerId, name: "Viewer", organizationMemberships: [] },
    },
  }),
}));
vi.mock("../../hooks/useSessionFeedback", () => ({
  useSessionFeedback: () => ({
    ratings: {},
    rateable: new Set<string>(),
    isError: false,
    retry: vi.fn(),
  }),
}));
vi.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("../../components/support/AppointmentSupportStatusCard", () => ({
  AppointmentSupportStatusCard: () => null,
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
// The resource cards read their own APIs; this suite pins the booking states.
vi.mock("../../components/appointments/detail/ResourceSnapshot", () => ({
  ResourceSnapshot: (props: { withheld: unknown }) => {
    mockResourcesWithheld.push(props.withheld);
    return null;
  },
  SessionFiles: () => null,
}));
const mockResourcesWithheld: unknown[] = vi.hoisted(() => []);

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
let currentDetail: TAppointmentDetail;
let currentReviewable: unknown[] = vi.hoisted(() => []);
let viewerId = vi.hoisted(() => "u-ethan");
/** What the read of the free extra sessions answers. */
let currentExtras: Record<string, unknown> | undefined;

const user = (id: string, name: string) => ({ id, name, image: null });

/** A six-session REQUEST-mode mentorship, Rachel → Ethan. */
function mentorshipDetail(over: {
  status: string;
  payments?: TAppointmentDetail["appointment"]["payments"];
  /** Sessions placed so far; six held rows when omitted. */
  sessions?: number;
}): TAppointmentDetail {
  const occurrences = Array.from({ length: over.sessions ?? 6 }, (_, i) => ({
    id: `occ-${i}`,
    appointmentId: "appt-1",
    startsAt: new Date(NOW + (4 + i) * DAY),
    endsAt: new Date(NOW + (4 + i) * DAY + 3_600_000),
    isTentative: true,
    completionStatus: "SCHEDULED",
    deletedAt: null,
    meeting: null,
  }));
  return {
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
      mentorship: {
        id: "sub-1",
        status: over.status,
        requestedAt: new Date(NOW - DAY),
        bookingSource: "REQUEST_SUBMITTED",
        pendingPaymentUrl:
          over.status === "APPROVED_PENDING_PAYMENT"
            ? "https://rzp.io/l/x"
            : null,
        mentorshipPlan: {
          id: "plan-1",
          title: "Comprehensive Mentorship",
          pricePaise: 600_000,
          priceCurrency: "INR",
          totalSessions: 6,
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
      payments: over.payments ?? [],
      rescheduleRequests: [],
      occurrences,
      participants: [],
      statusHistory: [],
    },
  } as unknown as TAppointmentDetail;
}

const adapter = (role: "learner" | "expert"): AppointmentActionAdapter => ({
  role,
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => [
    {
      key: "cancel",
      label: "Cancel booking",
      destructive: true,
      onClick: () => undefined,
    },
  ],
  renderDialogs: () => null,
});

function render(role: "learner" | "expert", operatorView = false) {
  return renderToStaticMarkup(
    <AppointmentDetailClient
      appointmentId="appt-1"
      role={role}
      adapter={adapter(role)}
      backHref="/back"
      resourceHrefs={{
        documents: "/back/appt-1/documents",
        recordings: "/back/appt-1/recordings",
      }}
      supportRequestsBase="/support/requests"
      expertId="cp-1"
      operatorView={operatorView}
    />,
  );
}

describe("expert · REQUESTED mentorship", () => {
  it("Approve/Decline own the slot; no money word on a session row; no progress bar; no Cancel", () => {
    viewerId = "u-ethan";
    currentDetail = mentorshipDetail({ status: "PENDING" });
    const html = render("expert");
    expect(html).toContain("Requested");
    expect(html).toContain("Rachel Anderson is waiting for your answer.");
    expect(html).toContain(">Approve<");
    expect(html).toContain("Decline…");
    // A PENDING mentorship holds for 30 d (expire-stale-requests.ts).
    expect(html).toMatch(/Held · 2\dd/);
    expect(html).toContain("Sessions · 6 held");
    expect(html).toContain(
      "Not due yet — Rachel Anderson is asked to pay after you approve.",
    );
    expect(html.toLowerCase()).not.toContain("awaiting payment");
    expect(html).not.toContain("No payment is attached");
    expect(html).not.toContain("Program progress");
    expect(html).not.toContain("Cancel booking");
  });
});

describe("learner · AWAITING_PAYMENT mentorship", () => {
  it("Pay ₹X with the GST split, the deadline and a countdown", () => {
    viewerId = "u-rachel";
    currentDetail = mentorshipDetail({
      status: "APPROVED_PENDING_PAYMENT",
      payments: [
        {
          id: "pay-1",
          userId: "u-rachel",
          amountPaise: 708_000,
          taxAmountPaise: 108_000,
          currency: "INR",
          paymentStatus: "PENDING",
          paymentMethod: "CARD",
          paymentGateway: "RAZORPAY",
          receiptUrl: null,
          createdAt: new Date(NOW - 3_600_000),
          expiresAt: new Date(NOW + 22 * 3_600_000),
          organizationId: null,
          consumerInvoice: null,
          legs: [],
          refunds: [],
          disputes: [],
          childPayments: [],
        },
      ] as unknown as TAppointmentDetail["appointment"]["payments"],
    });
    const html = render("learner");
    expect(html).toContain("Awaiting payment");
    expect(html).toContain("Pay ₹7,080.00 (₹6,000.00 + 18% GST) by ");
    expect(html).toContain("to keep your 6 held slots.");
    expect(html).toContain("Pay ₹7,080.00");
    // The countdown is the hold's clock, labelled as the hold.
    expect(html).toMatch(/Slot held 21h 5\dm/);
    expect(html).not.toMatch(/\dm left/);
    expect(html).toContain("Held · link sent");
    expect(html).toContain("₹7,080.00 due · Razorpay · link valid until ");
    // Nothing has been charged yet, so the money door names the booking.
    expect(html).toContain("Problem with this booking");
    expect(html).not.toContain("Program progress");
    expect(html).not.toContain("Cancel booking");
    expect(html).toContain("Withdraw request");
    // The pay verb also rides the mobile sticky bar; the withdrawal sits in
    // the Manage booking row at the foot of the page, not in the header.
    expect(html.split("Pay ₹7,080.00").length).toBeGreaterThanOrEqual(3);
    expect(html).toContain('aria-label="Manage booking"');
    expect(html.indexOf('aria-label="Manage booking"')).toBeLessThan(
      html.indexOf("Withdraw request"),
    );
    expect(html).not.toContain("More actions");
  });
});

describe("learner · REQUESTED mentorship (#1675 owner decision 2026-09-20)", () => {
  it("says the wait in the reason line, draws no action banner, and puts Withdraw after Get help", () => {
    viewerId = "u-rachel";
    currentDetail = mentorshipDetail({ status: "PENDING" });
    const html = render("learner");
    // A wait is not an action: the badge's reason line says it, the banner stays away.
    expect(html).toContain("Waiting for Ethan to answer (within 48 hours).");
    expect(html).not.toContain('aria-label="Needs you"');
    // Nothing was ever held, so the review route offers nothing and no form appears.
    expect(html).not.toContain('id="review"');
    // Demoted: the destructive control renders after "Get help", not
    // leading the action bar the way an actionable Pay/Approve would.
    expect(html.indexOf("Get help")).toBeLessThan(
      html.indexOf("Withdraw request"),
    );
  });
});

describe("learner · COMPLETED mentorship", () => {
  it("offers the review form in the page, never a link to the public profile", () => {
    viewerId = "u-rachel";
    currentDetail = mentorshipDetail({ status: "COMPLETED" });
    // The reviewable-sessions route's answer for this appointment.
    currentReviewable = [
      {
        appointmentId: "appt-1",
        expertProfileId: "cp-1",
        expertName: "Ethan",
        track: "ONE_TO_ONE",
        ratingUnitId: null,
        appointmentType: "MENTORSHIP",
        title: "Comprehensive Mentorship",
        heldAt: new Date(NOW - DAY).toISOString(),
        reviewed: false,
        profileIsPublic: true,
        existingReview: null,
      },
    ];
    const html = render("learner");
    currentReviewable = [];
    expect(html).toContain('id="review"');
    expect(html).toContain("Write a review of Ethan");
    expect(html).not.toContain("/explore/experts/");
  });
});

function confirmedOneOfFour(): TAppointmentDetail {
  const paid = mentorshipDetail({
    status: "APPROVED",
    payments: [
      {
        id: "pay-1",
        userId: "u-rachel",
        amountPaise: 708_000,
        taxAmountPaise: 108_000,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentMethod: "CARD",
        paymentGateway: "RAZORPAY",
        receiptUrl: null,
        createdAt: new Date(NOW - 3_600_000),
        expiresAt: null,
        organizationId: null,
        consumerInvoice: null,
        legs: [],
        refunds: [],
        disputes: [],
        childPayments: [],
      },
    ] as unknown as TAppointmentDetail["appointment"]["payments"],
  });
  const sub = paid.appointment.mentorship as unknown as Record<string, unknown>;
  sub.sessionsTotal = 4;
  sub.sessionsRefunded = 0;
  sub.schedulingPeriodStartsAt = new Date(NOW);
  sub.schedulingTimezone = "UTC";
  (sub.mentorshipPlan as Record<string, unknown>).totalSessions = 4;
  (sub.mentorshipPlan as Record<string, unknown>).sessionsPerWeek = 2;
  (sub.mentorshipPlan as Record<string, unknown>).durationInMonths = 1;
  paid.appointment.occurrences = [
    { ...paid.appointment.occurrences[0], isTentative: false },
  ];
  return paid;
}

describe("learner · CONFIRMED mentorship, one of four allocated (#1766)", () => {
  it("shows the entitlement count once in the header and no second bar", () => {
    viewerId = "u-rachel";
    currentDetail = confirmedOneOfFour();

    const html = render("learner");

    expect(html).not.toContain("0 of 1");
    expect(html.split("1 of 4 sessions scheduled")).toHaveLength(2);
    expect(html).not.toContain("Program progress");
  });
});

describe("the free extra sessions of a mentorship", () => {
  it.each([
    ["the expert of an approved plan", true, "u-ethan", "expert", "APPROVED"],
    [
      "the expert of one still requested",
      false,
      "u-ethan",
      "expert",
      "PENDING",
    ],
    ["its learner", false, "u-rachel", "learner", "APPROVED"],
  ] as const)("%s: may add one is %s", (_who, mayAdd, viewer, role, status) => {
    viewerId = viewer;
    currentDetail = { ...confirmedOneOfFour() };
    const { appointment } = currentDetail as {
      appointment: { mentorship: object };
    };
    appointment.mentorship = { ...appointment.mentorship, status };
    currentExtras = {
      allowed: 1,
      used: 0,
      longestMinutes: 60,
      lastSoldEndsAt: new Date(NOW).toISOString(),
      extras: [],
    };
    const html = render(role);
    currentExtras = undefined;
    expect(html.includes("Add an extra session")).toBe(mayAdd);
  });
});

describe("the next-session card at 390 px", () => {
  it("gives the time column a base width, so the countdown wraps below it instead of squeezing it", () => {
    viewerId = "u-rachel";
    currentDetail = confirmedOneOfFour();
    const html = render("learner");
    const card = html.match(
      /<div class="flex flex-wrap items-end justify-between gap-3"><div class="([^"]*)"><p class="text-xs font-medium text-muted-foreground">/,
    );
    expect(card?.[1]).toContain("basis-44");
  });
});

describe("expert · paid mentorship with no session scheduled yet", () => {
  it("counts down the time to schedule, never a held slot", () => {
    viewerId = "u-ethan";
    currentDetail = mentorshipDetail({
      status: "PENDING",
      sessions: 0,
      payments: [
        {
          id: "pay-1",
          paymentStatus: "SUCCEEDED",
          amountPaise: 708_000,
          taxAmountPaise: 108_000,
          currency: "INR",
          paymentMethod: "RAZORPAY",
          paymentGateway: "RAZORPAY",
          receiptUrl: null,
          createdAt: new Date(NOW - 3_600_000),
          capturedAt: new Date(NOW - 3_600_000),
          expiresAt: null,
          organizationId: null,
          consumerInvoice: null,
          legs: [],
          refunds: [],
          disputes: [],
          childPayments: [],
        },
      ] as unknown as TAppointmentDetail["appointment"]["payments"],
    });
    const html = render("expert").replace(/<!-- -->/g, "");
    expect(html).toMatch(/\d+h \d+m to schedule/);
    expect(html).not.toContain("Slot held");
  });
});

/** A scheduled webinar Ethan hosts, with nobody registered. */
function hostedWebinarDetail(): TAppointmentDetail {
  const base = mentorshipDetail({ status: "PENDING", sessions: 1 });
  return {
    appointment: {
      ...base.appointment,
      appointmentType: "WEBINAR",
      mentorship: null,
      webinar: {
        id: "web-1",
        status: "SCHEDULED",
        webinarPlan: {
          id: "wp-1",
          title: "Expert Workshop Webinar",
          pricePaise: 0,
          priceCurrency: "INR",
          expertProfileId: "cp-1",
          expertProfile: {
            id: "cp-1",
            userId: "u-ethan",
            user: user("u-ethan", "Ethan"),
          },
          collaborators: [],
        },
      },
      occurrences: base.appointment.occurrences.map((o) => ({
        ...o,
        isTentative: false,
      })),
    },
  } as unknown as TAppointmentDetail;
}

/** The page header's text, tags stripped. */
function headerText(html: string) {
  const header = /<header\b[^>]*>([\s\S]*?)<\/header>/.exec(html)?.[1] ?? "";
  return header
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("expert · hosted webinar header", () => {
  it("never reads 'with Registered attendees'; a 1:1 keeps the learner's name", () => {
    viewerId = "u-ethan";
    currentDetail = hostedWebinarDetail();
    const webinar = headerText(render("expert"));
    expect(webinar).toContain("Expert Workshop Webinar");
    expect(webinar).not.toContain("Registered attendees");
    expect(webinar).not.toMatch(/\bwith\b/);

    currentDetail = mentorshipDetail({ status: "PENDING" });
    expect(headerText(render("expert"))).toMatch(/\bwith Rachel Anderson\b/);
  });
});

describe("Resources card: which reads the page sends", () => {
  const paid = () => confirmedOneOfFour();
  it("a party's live booking reads them; a closed booking and an operator's view do not", () => {
    viewerId = "u-rachel";
    mockResourcesWithheld.length = 0;
    currentDetail = paid();
    render("learner");
    const closed = paid();
    (closed.appointment as Record<string, unknown>).deletedAt = new Date(NOW);
    currentDetail = closed;
    render("learner");
    render("expert");
    viewerId = "u-staff";
    currentDetail = paid();
    render("learner", true);
    expect(mockResourcesWithheld).toEqual([
      null,
      "closed",
      "closed",
      "operator",
    ]);
  });
});

/** A confirmed one-hour consultation, Rachel with Ethan, whose one session ended yesterday. */
function endedConsultationDetail(): TAppointmentDetail {
  return {
    appointment: {
      id: "appt-1",
      appointmentType: "CONSULTATION",
      organizationId: null,
      organization: null,
      deletedAt: null,
      mentorship: null,
      webinar: null,
      class: null,
      trial: null,
      consultation: {
        id: "c-1",
        status: "APPROVED",
        requestedAt: new Date(NOW - 3 * DAY),
        bookingSource: "DIRECT_CHECKOUT",
        pendingPaymentUrl: null,
        consultationPlan: {
          id: "plan-c",
          title: "Career strategy",
          pricePaise: 150_000,
          priceCurrency: "INR",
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
      payments: [],
      rescheduleRequests: [],
      occurrences: [
        {
          id: "occ-1",
          appointmentId: "appt-1",
          startsAt: new Date(NOW - DAY - 3_600_000),
          endsAt: new Date(NOW - DAY),
          isTentative: false,
          completionStatus: "COMPLETED",
          deletedAt: null,
          meeting: null,
        },
      ],
      participants: [],
      statusHistory: [],
    },
  } as unknown as TAppointmentDetail;
}

describe("learner · a consultation whose one session has ended", () => {
  it("offers that session's report under Help, with no Sessions card to carry it", () => {
    viewerId = "u-rachel";
    currentDetail = endedConsultationDetail();
    const html = render("learner");
    expect(html).not.toContain(">Sessions<");
    expect(html).toContain("Report a problem with this session");
  });
});

describe("learner · a cancelled plan that never had a session", () => {
  it("says the booking has ended, not that sessions are still to be scheduled", () => {
    viewerId = "u-rachel";
    currentDetail = mentorshipDetail({ status: "CANCELLED", sessions: 0 });
    const html = render("learner");
    expect(html).toContain("This booking has ended, so it has no sessions.");
    expect(html).not.toContain("No sessions scheduled yet.");
  });
});

describe("the learner's note on the booking page", () => {
  const withNote = () => {
    const detail = endedConsultationDetail();
    Object.assign(detail.appointment.consultation as object, {
      requestNotes: "Compare my two offers.",
    });
    return detail;
  };

  it("reads as the learner's own to them and by name to their expert", () => {
    viewerId = "u-rachel";
    currentDetail = withNote();
    expect(render("learner")).toContain("Your note");
    viewerId = "u-ethan";
    expect(render("expert")).toContain("Rachel&#x27;s note");
    expect(render("expert")).toContain("Compare my two offers.");
  });

  it("stays from anyone who is not a party to the booking", () => {
    viewerId = "u-someone";
    currentDetail = withNote();
    expect(render("expert")).not.toContain("Compare my two offers.");
  });

  it("never shows on a webinar", () => {
    viewerId = "u-ethan";
    const detail = hostedWebinarDetail();
    Object.assign(detail.appointment, {
      consultation: null,
      mentorship: null,
    });
    Object.assign(detail.appointment.webinar as object, {
      requestNotes: "Compare my two offers.",
    });
    currentDetail = detail;
    expect(render("expert")).not.toContain("Compare my two offers.");
  });
});
