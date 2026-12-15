/**
 * @jest-environment node
 */

/**
 * Batch C+F of #3215: dashboard, support, back-office, collaborator and
 * long-tail request-path reads load their relation trees in one statement.
 * Each case runs the real reader or route against a recording Prisma stub;
 * handlers that need richer rows than the stub seeds may still error after
 * the target read, so the run is settled and only recorded calls assert.
 */

import { NextRequest } from "next/server";
import {
  callsTo,
  resetRecording,
  rows,
  settled,
} from "../fixtures/recording-prisma";
import { mockAuthState, type MockCaller } from "../fixtures/auth-mocks";

jest.mock(
  "@/lib/prisma",
  () =>
    jest.requireActual("../fixtures/recording-prisma").recordingPrismaModule,
);
jest.mock(
  "@/lib/auth-helpers",
  () => jest.requireActual("../fixtures/auth-mocks").routeAuthModule,
);
jest.mock(
  "@/lib/auth-server",
  () => jest.requireActual("../fixtures/auth-mocks").authServerModule,
);
jest.mock(
  "@/lib/rate-limit",
  () => jest.requireActual("../fixtures/auth-mocks").rateLimitModule,
);
jest.mock(
  "@/lib/observability/report",
  () => jest.requireActual("../fixtures/auth-mocks").reportModule,
);
jest.mock(
  "@sentry/nextjs",
  () => jest.requireActual("../fixtures/auth-mocks").sentryModule,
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

const ID = "11111111-1111-4111-8111-111111111111";
const CONSULTANT_ID = "22222222-2222-4222-8222-222222222222";
const req = (path: string) => new NextRequest(`http://localhost${path}`);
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
    () => privacyExport(req("/api/user/privacy/export")),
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
