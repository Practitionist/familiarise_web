/**
 * @jest-environment node
 */

/**
 * Batch F2 of #3215: the remaining long-tail request-path reads (materials,
 * subscriptions list, profiles, members, products, topics, documents and
 * the org data readers) load in one statement. Each case runs the real
 * reader or route against the recording stub and asserts the strategy on
 * the recorded calls; handlers may error after the target read on stub
 * rows, so runs are settled.
 */

import { NextRequest } from "next/server";
import {
  expectJoinedCalls,
  resetRecording,
  rows,
  settled,
} from "../fixtures/recording-prisma";
import { mockAuthState } from "../fixtures/auth-mocks";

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
const ORG = "33333333-3333-4333-8333-333333333333";
const req = (path: string, init?: RequestInit) =>
  new NextRequest(`http://localhost${path}`, init);
const orgParams = { params: Promise.resolve({ orgId: ORG }) };
const admin = { id: "u3", role: "ADMIN" };

type Case = [
  string,
  string,
  string,
  () => Promise<unknown>,
  (() => void)?,
  ((a: Record<string, unknown>) => boolean)?,
];
const reads: Case[] = [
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
    () => ownProducts(req("/api/digital-products")),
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
  mockAuthState.caller = admin;
  mockAuthState.sessionUser = admin;
});

it.each(
  reads.map(
    ([name, model, method, run, arrange, keep]) =>
      [
        name,
        model,
        method,
        run,
        arrange ?? (() => undefined),
        keep ?? (() => true),
      ] as const,
  ),
)(
  "%s reads in one joined statement",
  async (_name, model, method, run, arrange, keep) => {
    arrange();
    await settled(run());
    expect(expectJoinedCalls(model, method, keep)).toBeGreaterThan(0);
  },
);
