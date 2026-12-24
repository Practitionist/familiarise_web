/**
 * @vitest-environment node
 */

/**
 * An id column is a uuid, so text that is not an id fails the statement instead of matching no row.
 * A filter typed into a URL, an id cut out of stored text and a route's id segment never reach an
 * id filter unless they are id-shaped: the filter names the id no row holds, the stored value is
 * dropped, and the route answers before it queries.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const calls: Array<{ model: string; method: string; args: unknown }> =
  vi.hoisted(() => []);

function defaultFor(method: string): unknown {
  if (method === "findMany" || method === "groupBy") return [];
  if (method === "count") return 0;
  if (method === "updateMany") return { count: 0 };
  return null;
}

vi.mock("@/lib/prisma", () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (args: unknown) => {
          calls.push({ model: name, method, args });
          return defaultFor(method);
        },
      },
    );
  const client: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === "__esModule") return false;
        if (prop === "$queryRaw") return async () => [];
        if (prop === "$transaction")
          return async (arg: unknown) =>
            Array.isArray(arg)
              ? Promise.all(arg)
              : (arg as (tx: unknown) => unknown)(client);
        return model(prop);
      },
    },
  );
  return { __esModule: true, default: client };
});
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
  requireApiAuth: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
  isPrivileged: () => true,
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "admin-1", role: "ADMIN" } }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  adminMutationLimiter: {},
}));
vi.mock("@/lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  flush: async () => true,
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
const mockReviewDoor = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => new Response("{}", { status: 200 })),
);
vi.mock("@/lib/verification/review-route", () => ({
  reviewVerificationDoor: (...args: unknown[]) => mockReviewDoor(...args),
}));

import { NextRequest } from "next/server";

import { POST as reportDismiss } from "@/app/api/admin/digital-products/[id]/reports/[reportId]/dismiss/route";
import { POST as productRestore } from "@/app/api/admin/digital-products/[id]/restore/route";
import {
  GET as disputeGet,
  PATCH as disputePatch,
} from "@/app/api/admin/disputes/[disputeId]/route";
import { PATCH as leadPatch } from "@/app/api/admin/leads/[leadId]/route";
import { GET as paymentGet } from "@/app/api/admin/payments/[paymentId]/route";
import { PATCH as verificationPatch } from "@/app/api/admin/verification/[verificationId]/route";
import {
  DELETE as announcementDelete,
  PATCH as announcementPatch,
} from "@/app/api/announcements/[id]/route";
import { GET as appointmentsGet } from "@/app/api/staff/appointments/route";
import {
  GET as feedbackGet,
  PATCH as feedbackPatch,
} from "@/app/api/staff/feedbacks/[feedbackId]/route";
import {
  GET as reportGet,
  PATCH as reportPatch,
} from "@/app/api/staff/moderation/reports/[reportId]/route";
import { GET as reportsGet } from "@/app/api/staff/moderation/reports/route";
import { GET as inboxCaseGet } from "@/app/api/staff/support-inbox/[caseKey]/route";
import { GET as refundPreviewGet } from "@/app/api/support/cases/[caseId]/recommendations/[recommendationId]/preview/route";
import {
  GET as caseGet,
  PATCH as casePatch,
} from "@/app/api/support/cases/[caseId]/route";
import { payoutListWhere } from "@/lib/api/operators/payouts";
import { opsLogWhere } from "@/lib/backoffice/ops-log-read";
import { frozenWalletAccountIds } from "@/lib/payments/wallet-freeze";
import { NO_ROW_ID } from "@/schemas/common/id";

const UUID = "0193a8b2-5c4e-7abc-8def-0123456789ab";
const JUNK = "not-an-id";
const reason = "Checked against the record";

const request = (path: string, method = "GET", body?: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const params = <P>(value: P) => ({ params: Promise.resolve(value) });
const sent = () => JSON.stringify(calls);

beforeEach(() => {
  calls.length = 0;
  mockReviewDoor.mockClear();
});

describe("a filter typed into the URL", () => {
  it("the audit log's operator filter names no operator unless it is an id", () => {
    const admin = { userId: UUID, role: "ADMIN" };
    expect(opsLogWhere(admin, { actorUserId: JUNK }).actorUserId).toBe(
      NO_ROW_ID,
    );
    expect(
      opsLogWhere(admin, { actorUserId: UUID.toUpperCase() }).actorUserId,
    ).toBe(UUID);
    expect(opsLogWhere(admin, {})).not.toHaveProperty("actorUserId");
  });

  it("a staff viewer's own id is the filter whatever they send", () => {
    const where = opsLogWhere(
      { userId: UUID, role: "STAFF" },
      { actorUserId: JUNK },
    );
    expect(where.actorUserId).toBe(UUID);
  });

  it("the payouts list's orgId names no organisation unless it is an id", () => {
    expect(JSON.stringify(payoutListWhere({ orgId: "acme" }))).toContain(
      `"organizationId":"${NO_ROW_ID}"`,
    );
    expect(JSON.stringify(payoutListWhere({ orgId: ` ${UUID} ` }))).toContain(
      `"organizationId":"${UUID}"`,
    );
    expect(JSON.stringify(payoutListWhere({}))).not.toContain("organizationId");
  });

  it("the appointments list's orgId names no organisation unless it is an id", async () => {
    await appointmentsGet(request("/api/staff/appointments?orgId=acme"));
    expect(calls.length).toBeGreaterThan(0);
    expect(sent()).not.toContain("acme");
    expect(sent()).toContain(`"organizationId":"${NO_ROW_ID}"`);

    calls.length = 0;
    await appointmentsGet(request(`/api/staff/appointments?orgId=${UUID}`));
    expect(sent()).toContain(`"organizationId":"${UUID}"`);
  });

  it("the moderation list's assignee and organisation filters name no row unless they are ids", async () => {
    await reportsGet(
      request(
        "/api/staff/moderation/reports?assignedToId=someone&organizationId=acme",
      ),
    );
    const listed = calls.find(
      (c) => c.model === "moderationReport" && c.method === "findMany",
    );
    expect(JSON.stringify(listed?.args)).toContain(
      `"assignedToId":"${NO_ROW_ID}"`,
    );
    expect(JSON.stringify(listed?.args)).toContain(
      `"organizationId":"${NO_ROW_ID}"`,
    );
    expect(sent()).not.toContain("someone");
    expect(sent()).not.toContain("acme");
  });

  it("the moderation list keeps its two words and a real id", async () => {
    await reportsGet(
      request(
        `/api/staff/moderation/reports?assignedToId=unassigned&organizationId=${UUID}`,
      ),
    );
    const listed = calls.find(
      (c) => c.model === "moderationReport" && c.method === "findMany",
    );
    expect(JSON.stringify(listed?.args)).toContain('"assignedToId":null');
    expect(JSON.stringify(listed?.args)).toContain(
      `"organizationId":"${UUID}"`,
    );
  });
});

describe("an id cut out of stored text", () => {
  it("a wallet-freeze event whose tail is not an id names no billing account", async () => {
    const db = {
      systemEvent: {
        findMany: async () => [
          { correlationId: `wallet-freeze:${UUID}`, category: "WALLET_FREEZE" },
          {
            correlationId: "wallet-freeze:legacy-account",
            category: "WALLET_FREEZE",
          },
        ],
      },
    };
    const frozen = await frozenWalletAccountIds(
      db as unknown as Parameters<typeof frozenWalletAccountIds>[0],
    );
    expect(frozen).toEqual([UUID]);
  });
});

describe("a route's id segment that is not an id", () => {
  const plainRoutes: Array<[string, () => Promise<Response>, number]> = [
    [
      "payment detail",
      () =>
        paymentGet(
          request("/api/admin/payments/pay_Abc123"),
          params({ paymentId: "pay_Abc123" }),
        ),
      400,
    ],
    [
      "dispute detail",
      () =>
        disputeGet(
          request(`/api/admin/disputes/${JUNK}`),
          params({ disputeId: JUNK }),
        ),
      400,
    ],
    [
      "feedback detail",
      () =>
        feedbackGet(
          request(`/api/staff/feedbacks/${JUNK}`),
          params({ feedbackId: JUNK }),
        ),
      400,
    ],
    [
      "feedback status",
      () =>
        feedbackPatch(
          request(`/api/staff/feedbacks/${JUNK}`, "PATCH", { status: "SEEN" }),
          params({ feedbackId: JUNK }),
        ),
      400,
    ],
    [
      "moderation report detail",
      () =>
        reportGet(
          request(`/api/staff/moderation/reports/${JUNK}`),
          params({ reportId: JUNK }),
        ),
      400,
    ],
    [
      "announcement edit",
      () =>
        announcementPatch(
          request(`/api/announcements/${JUNK}`, "PATCH", { title: "Hello" }),
          params({ id: JUNK }),
        ),
      400,
    ],
    [
      "announcement delete",
      () =>
        announcementDelete(
          request(`/api/announcements/${JUNK}`, "DELETE"),
          params({ id: JUNK }),
        ),
      400,
    ],
    [
      "verification decision",
      () =>
        verificationPatch(
          request(`/api/admin/verification/${JUNK}`, "PATCH", {}),
          params({ verificationId: JUNK }),
        ),
      400,
    ],
    [
      "support case detail",
      () =>
        caseGet(
          request(`/api/support/cases/${JUNK}`),
          params({ caseId: JUNK }),
        ),
      400,
    ],
    [
      "support case edit",
      () =>
        casePatch(
          request(`/api/support/cases/${JUNK}`, "PATCH", { priority: "HIGH" }),
          params({ caseId: JUNK }),
        ),
      400,
    ],
    [
      "refund preview, case",
      () =>
        refundPreviewGet(
          request(`/api/support/cases/${JUNK}/recommendations/${UUID}/preview`),
          params({ caseId: JUNK, recommendationId: UUID }),
        ),
      404,
    ],
    [
      "refund preview, recommendation",
      () =>
        refundPreviewGet(
          request(`/api/support/cases/${UUID}/recommendations/${JUNK}/preview`),
          params({ caseId: UUID, recommendationId: JUNK }),
        ),
      404,
    ],
    [
      "support inbox case",
      () =>
        inboxCaseGet(
          request(`/api/staff/support-inbox/c_${JUNK}`),
          params({ caseKey: `c_${JUNK}` }),
        ),
      404,
    ],
  ];

  it.each(plainRoutes)(
    "%s answers without a query",
    async (_label, run, status) => {
      const res = await run();
      expect(res.status).toBe(status);
      expect(calls).toEqual([]);
      expect(mockReviewDoor).not.toHaveBeenCalled();
    },
  );

  it("the routes that answer 400 say the id is invalid", async () => {
    const res = await paymentGet(
      request("/api/admin/payments/pay_Abc123"),
      params({ paymentId: "pay_Abc123" }),
    );
    expect(await res.json()).toEqual({
      error: "Invalid id",
      code: "INVALID_ID",
    });
  });

  it("the verification decision reaches its door with an id", async () => {
    await verificationPatch(
      request(`/api/admin/verification/${UUID}`, "PATCH", {}),
      params({ verificationId: UUID }),
    );
    expect(mockReviewDoor).toHaveBeenCalledTimes(1);
  });

  const doors: Array<[string, () => Promise<Response>]> = [
    [
      "product report dismiss, report",
      () =>
        reportDismiss(
          request(
            `/api/admin/digital-products/${UUID}/reports/${JUNK}/dismiss`,
            "POST",
            { reason },
          ),
          params({ id: UUID, reportId: JUNK }),
        ),
    ],
    [
      "product report dismiss, product",
      () =>
        reportDismiss(
          request(
            `/api/admin/digital-products/${JUNK}/reports/${UUID}/dismiss`,
            "POST",
            { reason },
          ),
          params({ id: JUNK, reportId: UUID }),
        ),
    ],
    [
      "product restore",
      () =>
        productRestore(
          request(`/api/admin/digital-products/${JUNK}/restore`, "POST", {
            reason,
          }),
          params({ id: JUNK }),
        ),
    ],
    [
      "dispute assignment",
      () =>
        disputePatch(
          request(`/api/admin/disputes/${JUNK}`, "PATCH", {
            assignedToUserId: null,
            expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
            reason,
          }),
          params({ disputeId: JUNK }),
        ),
    ],
    [
      "lead transition",
      () =>
        leadPatch(
          request(`/api/admin/leads/${JUNK}`, "PATCH", {
            from: "NEW",
            status: "CONTACTED",
            reason,
          }),
          params({ leadId: JUNK }),
        ),
    ],
    [
      "moderation report update",
      () =>
        reportPatch(
          request(`/api/staff/moderation/reports/${JUNK}`, "PATCH", {
            expectedStatus: "PENDING",
            expectedAssignedToId: null,
            reason,
          }),
          params({ reportId: JUNK }),
        ),
    ],
  ];

  it.each(doors)(
    "%s is refused as not found, with no query and no audit row",
    async (_label, run) => {
      const res = await run();
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("NOT_FOUND");
      expect(calls).toEqual([]);
    },
  );
});
