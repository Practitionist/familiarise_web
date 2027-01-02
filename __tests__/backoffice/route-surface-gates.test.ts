/**
 * @vitest-environment node
 */

/**
 * Admin routes gated on the back-office permission matrix: each asks for its
 * surface, and a role the matrix refuses gets 403 before any read or write.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "../../lib/auth/backoffice-permissions";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));

const mockViewer: { role: "ADMIN" | "STAFF" | "USER" } = vi.hoisted(() => ({
  role: "ADMIN",
}));
const mockGate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async (surface: BackofficeSurface) => {
    mockGate(surface);
    return (
      await vi.importActual<
        typeof import("../../lib/auth/backoffice-permissions")
      >("../../lib/auth/backoffice-permissions")
    ).hasBackofficePermission(mockViewer.role, surface)
      ? {
          session: {
            user: { id: "op-1", role: mockViewer.role },
            session: { createdAt: new Date() },
          },
        }
      : {
          error: (
            await vi.importActual<typeof import("next/server")>("next/server")
          ).NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
        };
  },
}));

// Every model answers an empty read and every `updateMany` succeeds, so only the gate decides the status.
const mockWrite = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
vi.mock("../../lib/prisma", () => {
  const model = {
    count: async () => 0,
    findMany: async () => [],
    findUnique: async () => null,
    findFirst: async () => null,
    aggregate: async () => ({ _sum: {}, _count: 0 }),
    groupBy: async () => [],
    updateMany: () => mockWrite(),
    updateManyAndReturn: async () => [],
    create: async () => ({ id: "ops-row" }),
  };
  const db: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "$transaction"
          ? (run: (tx: unknown) => Promise<unknown>) => run(db)
          : model,
    },
  );
  return {
    ALLOCATION_TX_TIMEOUT_MS: undefined,
    ALLOCATION_TX_MAX_WAIT_MS: undefined,
    __esModule: true,
    default: db,
  };
});
vi.mock("../../lib/trials/pricing-config", () => ({
  PRICING_CONFIG_ID: "singleton",
  getMinTrialPriceInPaise: async () => 0,
}));
vi.mock("../../lib/backoffice/today-money", () => ({
  readTodayMoney: async () => ({}),
}));
vi.mock("../../lib/maintenance", () => ({
  getMaintenanceState: async () => ({ phase: "OFF", bypassSecret: null }),
  setMaintenanceState: vi.fn(),
}));
vi.mock("../../lib/maintenance-edge", () => ({
  signMaintenanceBypassCookie: async () => "signed",
}));
vi.mock("../../lib/betterstack", () => ({
  createIncident: vi.fn(),
  resolveIncident: vi.fn(),
}));
vi.mock("../../actions/maintenance/drain-sessions", () => ({
  drainActiveSessions: vi.fn(),
  unfreezeChannelsAfterMaintenance: vi.fn(),
}));
vi.mock("../../actions/maintenance/pause-discount-codes", () => ({
  pauseDiscountCodes: vi.fn(),
}));
vi.mock("../../actions/maintenance/post-recovery", () => ({
  runPostRecovery: vi.fn(),
}));
vi.mock("../../lib/data/staff-appointments", () => ({
  getStaffAppointments: async () => ({ appointments: [] }),
}));
vi.mock("../../lib/data/booking-history", () => ({
  getBookingTimeline: async (id: string) => ({
    appointmentId: id,
    entries: [],
    truncated: false,
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  moneyOpsLimiter: undefined,
  gstRegisterDownloadLimiter: undefined,
  applyRateLimit: async () => null,
  participantReadLimiter: {},
}));
vi.mock("../../lib/storage/private-finance-object", () => ({
  privateFinanceObjectExists: async () => false,
  readPrivateFinanceObject: async () => null,
  createPrivateFinanceSignedUrl: vi.fn(),
}));

vi.mock("../../lib/support/case-service", () => ({
  supportMonthlyComplianceReport: async () => ({}),
}));
vi.mock("../../lib/support/deflection", () => ({
  supportHealthMetrics: async () => ({}),
  deflectionSince: async () => ({
    resolved: 0,
    escalated: 0,
    total: 0,
    resolvedUsers: 0,
    recontactedUsers: 0,
  }),
}));
vi.mock("../../lib/newsletter/service", () => ({
  listMailingListMembers: async () => ({ subscribers: [], total: 0 }),
  exportMailingListMembersCsv: async () => "",
  listSendableMailingListMembers: async () => [],
  withLiveMarketingConsent: async () => [],
}));
vi.mock("../../lib/email", () => ({
  SENDERS: { newsletter: "news@test" },
  getResendClient: () => null,
}));
vi.mock("../../lib/email/suppression", () => ({
  findSuppressed: async () => new Set<string>(),
  normaliseEmail: (email: string) => email.toLowerCase(),
}));
vi.mock("../../lib/api/scope/list-documents", () => ({
  listDocumentsScoped: async () => ({ documents: [], total: 0 }),
}));
vi.mock("../../lib/moderation/review-context", () => ({
  readReviewReportSignals: async () => new Map(),
  readReviewReportContext: async () => null,
  readExclusionDropsBelowGate: async () => false,
}));

import { GET as statsGet } from "../../app/api/admin/stats/route";
import {
  GET as trialPricingGet,
  PATCH as trialPricingPatch,
} from "../../app/api/admin/trial-pricing/route";
import { GET as cancellationsGet } from "../../app/api/admin/analytics/cancellations/route";
import { GET as maintenanceGet } from "../../app/api/admin/maintenance/route";
import { GET as preflightGet } from "../../app/api/admin/maintenance/preflight/route";
import { GET as metricsGet } from "../../app/api/staff/metrics/route";
import { GET as staffAppointmentsGet } from "../../app/api/staff/appointments/route";
import { GET as staffTimelineGet } from "../../app/api/staff/appointments/[appointmentId]/timeline/route";
import { GET as needsHumanGet } from "../../app/api/admin/sessions/needs-human/route";
import { GET as paymentsGet } from "../../app/api/admin/payments/route";
import { GET as paymentGet } from "../../app/api/admin/payments/[paymentId]/route";
import { GET as refundsGet } from "../../app/api/admin/refunds/route";
import { GET as refundBesideGet } from "../../app/api/admin/refunds/issue/route";
import { GET as disputesGet } from "../../app/api/admin/disputes/route";
import { GET as disputeGet } from "../../app/api/admin/disputes/[disputeId]/route";
import { GET as mentorshipsGet } from "../../app/api/admin/mentorships/route";
import { GET as tdsReturnGet } from "../../app/api/admin/compliance/tds-return/route";
import { GET as gstRegisterGet } from "../../app/api/admin/compliance/gst-register/route";
import { POST as erasureProcess } from "../../app/api/admin/erasure-requests/[id]/process/route";
import { POST as erasureReject } from "../../app/api/admin/erasure-requests/[id]/reject/route";
import { GET as settlementLinesGet } from "../../app/api/admin/settlements/lines/route";
import { GET as complianceReportGet } from "../../app/api/admin/support/compliance-report/route";
import { GET as supportHealthGet } from "../../app/api/admin/support/health/route";
import { GET as systemEventsGet } from "../../app/api/admin/system-events/route";
import { GET as incidentsGet } from "../../app/api/admin/incidents/route";
import { GET as newsletterGet } from "../../app/api/admin/newsletter/route";
import { POST as broadcastPost } from "../../app/api/admin/newsletter/broadcast/route";
import { GET as organizationsGet } from "../../app/api/admin/organizations/route";
import { GET as organizationSectionGet } from "../../app/api/admin/organizations/[orgId]/sections/[section]/route";
import { GET as documentsGet } from "../../app/api/admin/documents/route";
import { GET as usersGet } from "../../app/api/admin/users/route";
import { GET as verificationsGet } from "../../app/api/admin/verification/route";
import { PATCH as verificationPatch } from "../../app/api/admin/verification/[verificationId]/route";
import { GET as feedbacksGet } from "../../app/api/staff/feedbacks/route";
import { POST as feedbackBatchPost } from "../../app/api/staff/feedbacks/batch/route";
import {
  GET as feedbackGet,
  PATCH as feedbackPatch,
} from "../../app/api/staff/feedbacks/[feedbackId]/route";
import { GET as reportsGet } from "../../app/api/staff/moderation/reports/route";
import {
  GET as reportGet,
  PATCH as reportPatch,
} from "../../app/api/staff/moderation/reports/[reportId]/route";
import { POST as reportAction } from "../../app/api/staff/moderation/reports/[reportId]/action/route";
import { POST as reportUnban } from "../../app/api/staff/moderation/reports/[reportId]/unban/route";
import { DELETE as reviewDelete } from "../../app/api/staff/moderation/reviews/[reviewId]/route";
import { GET as feeSchedulesGet } from "../../app/api/admin/fee-schedules/route";
import {
  GET as discountCodesGet,
  POST as discountCodesPost,
} from "../../app/api/admin/discount-codes/route";
import { PATCH as discountCodePatch } from "../../app/api/admin/discount-codes/[codeId]/route";
import { GET as announcementsManageGet } from "../../app/api/announcements/manage/route";

import { eraseRequest } from "../fixtures/erasure-door";

const APPOINTMENT_ID = "3b0a1b7c-42cd-465e-8b4d-8dccba7f8820";
const ORG_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

const floorPatch = () =>
  trialPricingPatch(
    new NextRequest("http://test/api/admin/trial-pricing", {
      method: "PATCH",
      body: JSON.stringify({
        minTrialPricePaise: 9_900,
        reason: "Raise the floor for launch",
      }),
    }),
    { params: Promise.resolve({}) },
  );

const get = (path: string) => new NextRequest(`http://test${path}`);
const send = (method: string, path: string, body: unknown) =>
  new NextRequest(`http://test${path}`, {
    method,
    body: JSON.stringify(body),
  });
const REASON = "Checked against the submitted documents";
const idParams = <K extends string>(key: K) => ({
  params: Promise.resolve({
    [key]: "0193a8b2-0000-7000-8000-0000000000c1",
  } as Record<K, string>),
});

/** A permitted call reaches its read; a missing row or file answers 404 there. */
const routes: Array<
  [string, BackofficeSurface, () => Promise<Response>, number?]
> = [
  ["GET /api/admin/stats", "analytics.read", () => statsGet()],
  [
    "GET /api/admin/analytics/cancellations",
    "analytics.read",
    () =>
      cancellationsGet(
        new NextRequest("http://test/api/admin/analytics/cancellations"),
      ),
  ],
  ["GET /api/admin/trial-pricing", "trialPricing.manage", trialPricingGet],
  ["PATCH /api/admin/trial-pricing", "trialPricing.manage", floorPatch],
  ["GET /api/admin/maintenance", "maintenance.manage", maintenanceGet],
  ["GET /api/admin/maintenance/preflight", "maintenance.manage", preflightGet],
  [
    "GET /api/staff/metrics",
    "analytics.read",
    () => metricsGet(new NextRequest("http://test/api/staff/metrics")),
  ],
  [
    "GET /api/staff/appointments",
    "appointments.manage",
    () =>
      staffAppointmentsGet(
        new NextRequest("http://test/api/staff/appointments"),
      ),
  ],
  [
    "GET /api/staff/appointments/[id]/timeline",
    "appointments.manage",
    () =>
      staffTimelineGet(
        new NextRequest(
          `http://test/api/staff/appointments/${APPOINTMENT_ID}/timeline`,
        ),
        { params: Promise.resolve({ appointmentId: APPOINTMENT_ID }) },
      ),
  ],
  [
    "GET /api/admin/sessions/needs-human",
    "classSeries.support",
    () =>
      needsHumanGet(
        new NextRequest("http://test/api/admin/sessions/needs-human"),
      ),
  ],
  [
    "GET /api/admin/payments",
    "payments.read",
    () => paymentsGet(get("/api/admin/payments")),
  ],
  [
    "GET /api/admin/payments/[id]",
    "payments.read",
    () =>
      paymentGet(
        get("/api/admin/payments/0193a8b2-0000-7000-8000-0000000000c1"),
        idParams("paymentId"),
      ),
    404,
  ],
  [
    "GET /api/admin/refunds",
    "refunds.read",
    () => refundsGet(get("/api/admin/refunds")),
  ],
  [
    "GET /api/admin/refunds/issue",
    "refunds.manage",
    () => refundBesideGet(get("/api/admin/refunds/issue")),
    400,
  ],
  [
    "GET /api/admin/disputes",
    "disputes.read",
    () => disputesGet(get("/api/admin/disputes")),
  ],
  [
    "GET /api/admin/disputes/[id]",
    "disputes.read",
    () =>
      disputeGet(
        get("/api/admin/disputes/0193a8b2-0000-7000-8000-0000000000c1"),
        idParams("disputeId"),
      ),
    404,
  ],
  [
    "GET /api/admin/mentorships",
    "mentorships.read",
    () => mentorshipsGet(get("/api/admin/mentorships")),
  ],
  [
    "GET /api/admin/compliance/tds-return",
    "tds.read",
    () =>
      tdsReturnGet(
        get("/api/admin/compliance/tds-return?financialYear=2026-27&quarter=2"),
      ),
    404,
  ],
  [
    "GET /api/admin/compliance/gst-register",
    "compliance.manage",
    () =>
      gstRegisterGet(get("/api/admin/compliance/gst-register?period=2026-10")),
    404,
  ],
  [
    "POST /api/admin/erasure-requests/[id]/process",
    "compliance.manage",
    () =>
      erasureProcess(
        eraseRequest("0193a8b2-0000-7000-8000-0000000000c1"),
        idParams("id"),
      ),
    404,
  ],
  [
    "POST /api/admin/erasure-requests/[id]/reject",
    "compliance.manage",
    () =>
      erasureReject(
        new NextRequest(
          "http://test/api/admin/erasure-requests/0193a8b2-0000-7000-8000-0000000000c1/reject",
          {
            method: "POST",
            body: JSON.stringify({ reason: "Open dispute on the account" }),
          },
        ),
        idParams("id"),
      ),
    404,
  ],
  [
    "GET /api/admin/settlements/lines",
    "payouts.read",
    () => settlementLinesGet(get("/api/admin/settlements/lines")),
  ],
  [
    "GET /api/admin/support/compliance-report",
    "compliance.manage",
    () => complianceReportGet(get("/api/admin/support/compliance-report")),
  ],
  [
    "GET /api/admin/support/health",
    "systemJobs.manage",
    () => supportHealthGet(get("/api/admin/support/health")),
  ],
  [
    "GET /api/admin/system-events",
    "systemJobs.manage",
    () => systemEventsGet(get("/api/admin/system-events")),
  ],
  [
    // The one read behind System health's Incidents tab, which staff are shown.
    "GET /api/admin/incidents",
    "incidents.read",
    () => incidentsGet(get("/api/admin/incidents")),
  ],
  [
    "GET /api/admin/newsletter",
    "newsletter.manage",
    () => newsletterGet(get("/api/admin/newsletter")),
  ],
  [
    "POST /api/admin/newsletter/broadcast (preview)",
    "newsletter.send",
    () =>
      broadcastPost(
        send("POST", "/api/admin/newsletter/broadcast", { mode: "preview" }),
        { params: Promise.resolve({}) },
      ),
  ],
  [
    "POST /api/admin/newsletter/broadcast (render)",
    "newsletter.send",
    () =>
      broadcastPost(
        send("POST", "/api/admin/newsletter/broadcast", {
          mode: "render",
          htmlBody: "<p>Hello</p>",
        }),
        { params: Promise.resolve({}) },
      ),
  ],
  [
    "GET /api/admin/organizations",
    "organizations.manage",
    () => organizationsGet(get("/api/admin/organizations")),
  ],
  [
    "GET /api/admin/organizations/[orgId]/sections/[section]",
    "organizations.manage",
    () =>
      organizationSectionGet(
        get(`/api/admin/organizations/${ORG_ID}/sections/members`),
        { params: Promise.resolve({ orgId: ORG_ID, section: "members" }) },
      ),
    404,
  ],
  [
    "GET /api/admin/documents",
    "users.verify",
    () => documentsGet(get("/api/admin/documents")),
  ],
  [
    "GET /api/admin/users",
    "users.read",
    () => usersGet(get("/api/admin/users")),
  ],
  [
    "GET /api/admin/verification",
    "users.verify",
    () => verificationsGet(get("/api/admin/verification")),
  ],
  [
    "PATCH /api/admin/verification/[id]",
    "users.verify",
    () =>
      verificationPatch(
        send(
          "PATCH",
          "/api/admin/verification/0193a8b2-0000-7000-8000-0000000000c1",
          {
            status: "APPROVED",
            reason: REASON,
          },
        ),
        idParams("verificationId"),
      ),
    404,
  ],
  [
    "GET /api/staff/feedbacks",
    "feedback.manage",
    () => feedbacksGet(get("/api/staff/feedbacks")),
  ],
  [
    "GET /api/staff/feedbacks/[id]",
    "feedback.manage",
    () =>
      feedbackGet(
        get("/api/staff/feedbacks/0193a8b2-0000-7000-8000-0000000000c1"),
        idParams("feedbackId"),
      ),
    404,
  ],
  [
    "PATCH /api/staff/feedbacks/[id]",
    "feedback.manage",
    () =>
      feedbackPatch(
        send(
          "PATCH",
          "/api/staff/feedbacks/0193a8b2-0000-7000-8000-0000000000c1",
          { status: "ACKNOWLEDGED" },
        ),
        idParams("feedbackId"),
      ),
    404,
  ],
  [
    "POST /api/staff/feedbacks/batch",
    "feedback.manage",
    () =>
      feedbackBatchPost(
        send("POST", "/api/staff/feedbacks/batch", {
          ids: ["0191a1b2-0000-7000-8000-000000000001"],
          status: "ACKNOWLEDGED",
        }),
      ),
  ],
  [
    "GET /api/staff/moderation/reports",
    "moderation.manage",
    () => reportsGet(get("/api/staff/moderation/reports")),
  ],
  [
    "GET /api/staff/moderation/reports/[id]",
    "moderation.manage",
    () =>
      reportGet(
        get(
          "/api/staff/moderation/reports/0193a8b2-0000-7000-8000-0000000000c1",
        ),
        idParams("reportId"),
      ),
    404,
  ],
  [
    "PATCH /api/staff/moderation/reports/[id]",
    "moderation.manage",
    () =>
      reportPatch(
        send(
          "PATCH",
          "/api/staff/moderation/reports/0193a8b2-0000-7000-8000-0000000000c1",
          {
            status: "UNDER_REVIEW",
            expectedStatus: "PENDING",
            expectedAssignedToId: null,
            reason: REASON,
          },
        ),
        idParams("reportId"),
      ),
    404,
  ],
  [
    "POST /api/staff/moderation/reports/[id]/action",
    "moderation.manage",
    () =>
      reportAction(
        send(
          "POST",
          "/api/staff/moderation/reports/0193a8b2-0000-7000-8000-0000000000c1/action",
          {
            actionType: "WARNING_ISSUED",
            reason: REASON,
          },
        ),
        idParams("reportId"),
      ),
    404,
  ],
  [
    "POST /api/staff/moderation/reports/[id]/unban",
    "users.moderate",
    () =>
      reportUnban(
        send(
          "POST",
          "/api/staff/moderation/reports/0193a8b2-0000-7000-8000-0000000000c1/unban",
          {
            reason: REASON,
          },
        ),
        idParams("reportId"),
      ),
    404,
  ],
  [
    "DELETE /api/staff/moderation/reviews/[id]",
    "users.moderate",
    () =>
      reviewDelete(
        send(
          "DELETE",
          "/api/staff/moderation/reviews/0193a8b2-0000-7000-8000-0000000000c1",
          {
            reason: REASON,
          },
        ),
        idParams("reviewId"),
      ),
    404,
  ],
  [
    "GET /api/admin/fee-schedules",
    "payments.read",
    () => feeSchedulesGet(get("/api/admin/fee-schedules")),
  ],
  [
    "GET /api/announcements/manage",
    "announcements.manage",
    () => announcementsManageGet(get("/api/announcements/manage")),
  ],
  [
    "GET /api/admin/discount-codes",
    "discounts.manage",
    () => discountCodesGet(get("/api/admin/discount-codes")),
  ],
  [
    "POST /api/admin/discount-codes",
    "discounts.manage",
    () =>
      discountCodesPost(
        send("POST", "/api/admin/discount-codes", {
          code: "WELCOME10",
          discountType: "PERCENTAGE",
          percentBps: 1000,
          reason: REASON,
        }),
        { params: Promise.resolve({}) },
      ),
    201,
  ],
  [
    "PATCH /api/admin/discount-codes/[id]",
    "discounts.manage",
    () =>
      discountCodePatch(
        send(
          "PATCH",
          "/api/admin/discount-codes/0193a8b2-0000-7000-8000-0000000000c1",
          {
            isActive: false,
            reason: REASON,
          },
        ),
        idParams("codeId"),
      ),
    404,
  ],
];

const cases = routes.flatMap(([name, surface, call, ok = 200]) =>
  (["ADMIN", "STAFF", "USER"] as const).map(
    (role) =>
      [
        name,
        role,
        surface,
        call,
        hasBackofficePermission(role, surface) ? ok : 403,
      ] as const,
  ),
);

beforeEach(() => vi.clearAllMocks());

it("puts the newsletter list, with its subscriber emails, on an ADMIN-only key", () => {
  expect(hasBackofficePermission("ADMIN", "newsletter.manage")).toBe(true);
  expect(hasBackofficePermission("STAFF", "newsletter.manage")).toBe(false);
  expect(
    cases.find(
      ([name, role]) =>
        name === "GET /api/admin/newsletter" && role === "STAFF",
    )?.[4],
  ).toBe(403);
});

it("puts the trial-price floor on an ADMIN-only key", () => {
  expect(hasBackofficePermission("ADMIN", "trialPricing.manage")).toBe(true);
  expect(hasBackofficePermission("STAFF", "trialPricing.manage")).toBe(false);
});

it("puts discount codes, read and write, on an ADMIN-only key", () => {
  expect(hasBackofficePermission("ADMIN", "discounts.manage")).toBe(true);
  expect(hasBackofficePermission("STAFF", "discounts.manage")).toBe(false);
  const staff = cases.filter(
    ([name, role]) => name.includes("/discount-codes") && role === "STAFF",
  );
  expect(staff).toHaveLength(3);
  for (const [, , , , status] of staff) expect(status).toBe(403);
});

it.each(cases)(
  "%s as %s asks for %s and answers %i",
  async (_name, role, surface, call, status) => {
    mockViewer.role = role;
    const res = await call();
    expect(mockGate).toHaveBeenCalledWith(surface);
    expect(res.status).toBe(status);
    const body: unknown = await res.json().catch(() => null);
    expect(status === 403 ? body : { code: "FORBIDDEN" }).toMatchObject({
      code: "FORBIDDEN",
    });
  },
);

it("a refused trial-pricing PATCH never writes the floor", async () => {
  mockViewer.role = "STAFF";
  expect((await floorPatch()).status).toBe(403);
  expect(mockWrite).not.toHaveBeenCalled();
});
