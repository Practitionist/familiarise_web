/**
 * @vitest-environment node
 */

/**
 * Dashboard, support, back-office, collaborator and
 * long-tail request-path reads load their relation trees in one statement.
 * Each case runs the real reader or route against a recording Prisma stub;
 * handlers that need richer rows than the stub seeds may still error after
 * the target read, so the run is settled and only recorded calls assert.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  callsTo,
  resetRecording,
  rows,
  settled,
} from "../fixtures/recording-prisma.vt";
import { mockAuthState, type MockCaller } from "../fixtures/auth-mocks.vt";

vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/recording-prisma.vt")>(
        "../fixtures/recording-prisma.vt",
      )
    ).recordingPrismaModule,
);
vi.mock(
  "@/lib/auth-helpers",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).routeAuthModule,
);
vi.mock(
  "@/lib/auth-server",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).authServerModule,
);
vi.mock(
  "@/lib/rate-limit",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).rateLimitModule,
);
vi.mock(
  "@/lib/observability/report",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).reportModule,
);
vi.mock(
  "@sentry/nextjs",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).sentryModule,
);

import { readPendingCheckout } from "@/lib/data/pending-checkout";
import { readConsultantPayoutDetail } from "@/lib/data/consultant-payout-detail";
import { getMyProgramData } from "@/lib/data/org-member-program";
import { getMyArrangementData } from "@/lib/data/org-member-arrangement";
import { getConsultantDashboard } from "@/lib/data/consultant-dashboard";
import { buildSupportContext } from "@/lib/support/context";
import { readCaseBooking } from "@/lib/support/case-workspace";
import { readBookingOps } from "@/lib/backoffice/booking-ops-read";
import { readClassSeries } from "@/lib/backoffice/class-series-read";
import {
  readDisputesAwaitingFigure,
  readStuckOwedRefunds,
  readUnsentSupportRefunds,
} from "@/lib/backoffice/needs-human";
import {
  getMyCollaborations,
  getOrgHostedCollaborations,
} from "@/lib/collaborators/queries";
import { GET as privacyExport } from "@/app/api/user/privacy/export/route";
import { GET as approvalPayments } from "@/app/api/dashboard/admin/approval-payments/route";
import { GET as planner } from "@/app/api/dashboard/consultant/[consultantId]/planner/route";
import { GET as consultantProfile } from "@/app/api/user/consultants/[id]/route";
import { readBookingMaterials } from "@/lib/plans/booking-materials";
import { readAllocationRequest } from "@/lib/data/allocation-request";
import { readEventCapacity } from "@/lib/payments/checkout/locks";
import { getBookingTimeline } from "@/lib/data/booking-history";
import { readOrgPendingRequests } from "@/lib/data/org-pending-requests";
import { getOrgAnalytics } from "@/lib/data/org-analytics";
import { getOperatorOrganizations } from "@/lib/data/org-workspace";
import { resolveActivationSignals } from "@/lib/enterprise/org-activation-signals";
import { previewRemediation } from "@/lib/maintenance-remediation";
import { readFilesExport } from "@/lib/compliance/privacy-files-export";
import { readReviewReportContext } from "@/lib/moderation/review-context";
import { GET as subscriptionsList } from "@/app/api/bookings/subscriptions/route";
import { GET as orgMaterials } from "@/app/api/organizations/[orgId]/materials/route";
import { GET as consultantByUser } from "@/app/api/profiles/consultant/route";
import { GET as eventSeats } from "@/app/api/participants/event-seats/route";
import { POST as report } from "@/app/api/report/route";
import { GET as consulteeDetail } from "@/app/api/user/consultees/[id]/route";
import { GET as overage } from "@/app/api/overage/route";
import { GET as memberDetail } from "@/app/api/organizations/[orgId]/members/[memberId]/route";
import { GET as members } from "@/app/api/organizations/[orgId]/members/route";
import { GET as rateCard } from "@/app/api/organizations/[orgId]/rate-cards/[cardId]/route";
import { GET as ownProducts } from "@/app/api/digital-products/route";
import { GET as orgProducts } from "@/app/api/organizations/[orgId]/digital-products/route";
import { GET as topics } from "@/app/api/topics/route";
import { GET as staffDocuments } from "@/app/api/staff/appointments/[appointmentId]/documents/route";

const ID = "11111111-1111-4111-8111-111111111111";
const CONSULTANT_ID = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";
const orgParams = { params: Promise.resolve({ orgId: ORG }) };
const req = (
  path: string,
  init?: ConstructorParameters<typeof NextRequest>[1],
) => new NextRequest(`http://localhost${path}`, init);
const admin: MockCaller = { id: "u3", role: "ADMIN" };

type Args = Record<string, unknown>;
const sel = (a: Args) => a.select as Record<string, Args> | undefined;
const programRun = () =>
  getMyProgramData({
    orgId: "org1",
    orgMembershipId: "m1",
    userId: "u1",
    learnerProfileId: "ce1",
  });
const arrangeProgram = () =>
  (rows["programAssignment.findMany"] = [
    {
      id: "pa1",
      program: {
        id: "pr1",
        type: "LICENSED",
        licensedSeatConfig: {},
        creditPoolConfig: {},
        contract: { id: "c1", status: "ACTIVE" },
      },
    },
  ]);
const arrangementRun = () =>
  getMyArrangementData({
    orgId: "org1",
    payoutRecipient: "SELF",
    expertProfileId: "cp1",
    rateCardOverrideId: null,
  });
const plannerRun = () =>
  planner(req("/x"), {
    params: Promise.resolve({ consultantId: CONSULTANT_ID }),
  });
const arrangePlanner = () => {
  mockAuthState.caller = {
    id: "u2",
    role: "CONSULTANT",
    expertProfileId: CONSULTANT_ID,
  };
};
const arrangeSeats = () =>
  (rows["class.findUnique"] = {
    id: "cls1",
    status: "COMPLETED",
    classPlan: { title: "Series", totalSessions: 2 },
    appointment: { id: "appt1" },
  });

type Case = [
  string,
  string,
  string,
  () => Promise<unknown>,
  (() => void)?,
  ((a: Args) => boolean)?,
  number?,
];
const reads: Case[] = [
  [
    "pending checkout",
    "payment",
    "findFirst",
    () => readPendingCheckout({ paymentId: "pay-1", viewerUserId: "u1" }),
  ],
  [
    "consultant payout detail",
    "expertPayout",
    "findFirst",
    () =>
      readConsultantPayoutDetail({ payoutId: "po-1", expertProfileId: "cp1" }),
  ],
  [
    "org member program assignments",
    "programAssignment",
    "findMany",
    programRun,
    arrangeProgram,
    (a) => "include" in a,
  ],
  [
    "org member program utilizations",
    "bookingUtilization",
    "findMany",
    programRun,
    arrangeProgram,
  ],
  [
    "org member program appointments",
    "appointment",
    "findMany",
    programRun,
    arrangeProgram,
  ],
  [
    "org member arrangement sessions",
    "appointment",
    "findMany",
    arrangementRun,
  ],
  [
    "consultant dashboard profile",
    "expertProfile",
    "findUnique",
    () => getConsultantDashboard(CONSULTANT_ID),
  ],
  [
    "support context",
    "appointment",
    "findUnique",
    () => buildSupportContext("t1", "appt1", "u1"),
  ],
  [
    "case booking",
    "appointment",
    "findUnique",
    () => readCaseBooking("appt1", { id: "u1", name: "Learner" }),
  ],
  ["booking ops", "appointment", "findUnique", () => readBookingOps("appt1")],
  [
    "class series seats",
    "appointmentParticipant",
    "findMany",
    () => readClassSeries("cls1"),
    arrangeSeats,
  ],
  ["stuck owed refunds", "payment", "findMany", () => readStuckOwedRefunds()],
  [
    "disputes awaiting figure",
    "dispute",
    "findMany",
    () => readDisputesAwaitingFigure(),
  ],
  [
    "unsent support refunds",
    "supportFinancialRecommendation",
    "findMany",
    () => readUnsentSupportRefunds(),
  ],
  [
    "my collaborations",
    "collaborator",
    "findMany",
    () => getMyCollaborations("cp1"),
    undefined,
    undefined,
    2,
  ],
  [
    "org hosted webinar plans",
    "webinarPlan",
    "findMany",
    () => getOrgHostedCollaborations("org1"),
  ],
  [
    "org hosted class plans",
    "classPlan",
    "findMany",
    () => getOrgHostedCollaborations("org1"),
  ],
  [
    "privacy export user",
    "user",
    "findUnique",
    () => privacyExport(),
    () => {
      mockAuthState.sessionUser = {
        id: "u1",
        role: "CONSULTEE",
        learnerProfileId: "ce1",
      };
      rows["user.findUnique"] = { id: "u1" };
    },
    (a) => !!sel(a)?.dateOfBirth,
  ],
  [
    "approval payment consultations",
    "consultation",
    "findMany",
    () => approvalPayments(),
  ],
  [
    "approval payment mentorships",
    "mentorship",
    "findMany",
    () => approvalPayments(),
  ],
  ["approval payment trials", "trial", "findMany", () => approvalPayments()],
  ["planner webinars", "webinar", "findMany", plannerRun, arrangePlanner],
  ["planner classes", "class", "findMany", plannerRun, arrangePlanner],
  [
    "consultant profile",
    "expertProfile",
    "findUnique",
    () => consultantProfile(req("/x"), { params: Promise.resolve({ id: ID }) }),
    () => {
      mockAuthState.sessionUser = { id: "owner", role: "CONSULTANT" };
      rows["expertProfile.findUnique"] = {
        userId: "owner",
        verificationStatus: "VERIFIED",
      };
    },
    (a) => !!sel(a)?.reviews,
  ],
  [
    "booking materials",
    "appointment",
    "findFirst",
    () => readBookingMaterials(ID, "u1"),
  ],
  [
    "allocation subscription",
    "mentorship",
    "findUnique",
    () => readAllocationRequest(ID, "subscription"),
  ],
  [
    "allocation consultation",
    "consultation",
    "findUnique",
    () => readAllocationRequest(ID, "consultation"),
  ],
  [
    "checkout class capacity",
    "class",
    "findUnique",
    () => readEventCapacity("CLASS", ID),
  ],
  [
    "booking timeline",
    "appointment",
    "findUnique",
    () => getBookingTimeline(ID, { kind: "all" }),
  ],
  [
    "org pending consultations",
    "consultation",
    "findMany",
    () => readOrgPendingRequests(ORG),
  ],
  [
    "org pending mentorships",
    "mentorship",
    "findMany",
    () => readOrgPendingRequests(ORG),
  ],
  [
    "org analytics programs",
    "program",
    "findMany",
    () => getOrgAnalytics(ORG),
    () =>
      (rows["organization.findUnique"] = {
        status: "ACTIVE",
        canSponsor: true,
        canHost: true,
        billingAccount: null,
      }),
    (a) => !!(a.select as Record<string, unknown> | undefined)?.assignments,
  ],
  [
    "operator organizations",
    "orgMembership",
    "findMany",
    () => getOperatorOrganizations("u1"),
  ],
  [
    "activation signals",
    "programAssignment",
    "findMany",
    () => resolveActivationSignals(ORG),
  ],
  [
    "remediation preview",
    "appointment",
    "findMany",
    () =>
      previewRemediation(
        {
          windowId: "w1",
          startsAt: "2026-01-01T00:00:00.000Z",
          endsAt: "2026-01-01T01:00:00.000Z",
        },
        "admin1",
      ),
    () => (rows["maintenanceWindow.findFirst"] = { id: "w1" }),
  ],
  [
    "privacy files (materials)",
    "planMaterial",
    "findMany",
    () => readFilesExport("u1"),
  ],
  [
    "privacy files (purchases)",
    "digitalProductPurchase",
    "findMany",
    () => readFilesExport("u1"),
  ],
  [
    "subscriptions list",
    "mentorship",
    "findMany",
    () => subscriptionsList(req("/api/bookings/subscriptions")),
  ],
  [
    "org materials",
    "planMaterial",
    "findMany",
    () => orgMaterials(req("/x"), orgParams),
  ],
  [
    "consultant by user",
    "expertProfile",
    "findFirst",
    () => consultantByUser(req("/api/profiles/consultant?userId=u9")),
  ],
  ["event seats", "appointmentParticipant", "findMany", () => eventSeats()],
  [
    "report review read",
    "expertReview",
    "findFirst",
    () =>
      report(
        req("/api/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "REVIEW",
            reason: "OTHER",
            reviewId: ID,
          }),
        }),
      ),
    () => {
      mockAuthState.sessionUser = { id: "u3", role: "ADMIN" };
    },
  ],
  [
    "consultee detail",
    "learnerProfile",
    "findUnique",
    () => consulteeDetail(req("/x"), { params: Promise.resolve({ id: ID }) }),
    () => {
      mockAuthState.caller = {
        id: "u1",
        role: "CONSULTEE",
        learnerProfileId: ID,
      };
    },
  ],
  ["overage queue", "overageEvent", "findMany", () => overage()],
  [
    "member detail",
    "orgMembership",
    "findFirst",
    () =>
      memberDetail(req("/x"), {
        params: Promise.resolve({ orgId: ORG, memberId: ID }),
      }),
  ],
  [
    "members list",
    "orgMembership",
    "findMany",
    () => members(req("/x"), orgParams),
  ],
  [
    "rate card",
    "rateCard",
    "findFirst",
    () =>
      rateCard(req("/x"), {
        params: Promise.resolve({ orgId: ORG, cardId: ID }),
      }),
  ],
  [
    "own digital products",
    "digitalProduct",
    "findMany",
    () => ownProducts(),
    () => {
      mockAuthState.caller = {
        id: "u2",
        role: "CONSULTANT",
        expertProfileId: "cp1",
      };
    },
  ],
  [
    "org digital products",
    "digitalProduct",
    "findMany",
    () => orgProducts(req("/x"), orgParams),
  ],
  [
    "topics with counts",
    "topic",
    "findMany",
    () => topics(req("/api/topics?withProgramCount=true")),
  ],
  [
    "staff documents",
    "appointmentDocument",
    "findMany",
    () =>
      staffDocuments(req("/x"), {
        params: Promise.resolve({ appointmentId: ID }),
      }),
  ],
  [
    "moderation review context",
    "appointment",
    "findUnique",
    () => readReviewReportContext(ID),
  ],
];

beforeEach(() => {
  resetRecording();
  mockAuthState.sessionUser = null;
  mockAuthState.caller = admin;
});

it.each(
  reads.map(
    ([name, model, method, run, arrange, keep, expected]) =>
      [
        name,
        model,
        method,
        run,
        arrange ?? (() => undefined),
        keep ?? (() => true),
        expected,
      ] as const,
  ),
)(
  "%s reads in one joined statement",
  async (_name, model, method, run, arrange, keep, expected) => {
    arrange();
    await settled(run());
    const matching = callsTo(model, method).filter((c) => keep(c.args));
    expect(matching.length).toBeGreaterThan(0);
    expect(matching.length).toBe(expected ?? matching.length);
    for (const call of matching) {
      expect(call.args).toEqual(
        expect.objectContaining({ relationLoadStrategy: "join" }),
      );
    }
  },
);

it("orders each nested list read first or cut with take", async () => {
  await settled(
    readPendingCheckout({ paymentId: "pay-1", viewerUserId: "u1" }),
  );
  expect(sel(callsTo("payment", "findFirst")[0].args)?.legs?.orderBy).toEqual({
    createdAt: "asc",
  });

  resetRecording();
  await settled(buildSupportContext("t1", "appt1", "u1"));
  expect(
    sel(callsTo("appointment", "findUnique")[0].args)?.participants?.orderBy,
  ).toEqual({ id: "asc" });

  resetRecording();
  await settled(readCaseBooking("appt1", { id: "u1", name: "Learner" }));
  expect(
    sel(callsTo("appointment", "findUnique")[0].args)?.participants?.orderBy,
  ).toEqual({ id: "asc" });

  resetRecording();
  await settled(getMyCollaborations("cp1"));
  const [webinars] = callsTo("collaborator", "findMany");
  const plan = (webinars.args.include as Record<string, Args>)?.webinarPlan;
  const runs = sel(plan as Args)?.webinars as Args | undefined;
  const appointment = (runs?.include as Record<string, Args>)?.appointment;
  expect(
    (appointment?.include as Record<string, Args>)?.occurrences?.orderBy,
  ).toEqual({
    startsAt: "asc",
  });

  resetRecording();
  rows["expertProfile.findUnique"] = {
    userId: "u2",
    user: {
      timezone: "UTC",
      learnerProfile: { id: "lp1" },
      image: null,
      profileDisplayImage: null,
      _count: { workExperiences: 0 },
    },
    _count: {
      subDomains: 0,
      tags: 0,
      availabilityWindowsWeekly: 0,
      availabilityWindowsCustom: 0,
      consultationPlans: 0,
      mentorshipPlans: 0,
      webinarPlans: 0,
      classPlans: 0,
      digitalProducts: 0,
    },
    payoutAccounts: [],
    taxInfo: null,
    availabilityWindowsWeekly: [],
    availabilityWindowsCustom: [],
  };
  await settled(getConsultantDashboard(CONSULTANT_ID));
  expect(
    sel(callsTo("expertProfile", "findUnique")[0].args)?.payoutAccounts
      ?.orderBy,
  ).toEqual({ id: "asc" });

  resetRecording();
  mockAuthState.sessionUser = { id: "owner", role: "CONSULTANT" };
  rows["expertProfile.findUnique"] = {
    userId: "owner",
    verificationStatus: "VERIFIED",
  };
  await settled(
    consultantProfile(req("/x"), { params: Promise.resolve({ id: ID }) }),
  );
  const reviewsCall = callsTo("expertProfile", "findUnique").find(
    (c) => sel(c.args)?.reviews,
  );
  expect(reviewsCall).toBeDefined();
  expect(sel(reviewsCall!.args)?.reviews?.orderBy).toEqual({ id: "asc" });
});
