/**
 * @vitest-environment node
 */

/**
 * A money list refuses a query parameter it no longer reads. Ignoring one
 * would answer with a wider list than the caller asked for, so the request is
 * a 400 that names the parameter and what replaced it; the same request
 * without it is answered as before.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const model = vi.hoisted(() => () => ({
  findMany: vi.fn(async () => []),
  count: vi.fn(async () => 0),
  groupBy: vi.fn(async () => []),
}));
const mockPrisma = vi.hoisted(() => ({
  payment: model(),
  refund: model(),
  dispute: model(),
  expertPayout: model(),
  consumerInvoice: model(),
  organizationInvoice: model(),
  user: model(),
}));
const mockGate = vi.hoisted(() => vi.fn());

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: (surface: string) => mockGate(surface),
}));
vi.mock("../../lib/payments/payouts", () => ({}));
vi.mock("../../lib/payments/billing/invoice-balance", () => ({
  readCreditedSettlements: async () => new Map(),
  readCreditUses: async () => () => ({ taken: [], given: [] }),
  outstandingPaiseByInvoice: async () => new Map(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));

import { GET as disputesGet } from "../../app/api/admin/disputes/route";
import { GET as invoicesGet } from "../../app/api/admin/invoices/route";
import { GET as paymentsGet } from "../../app/api/admin/payments/route";
import { GET as payoutsGet } from "../../app/api/admin/payouts/route";
import { GET as refundsGet } from "../../app/api/admin/refunds/route";
import { removedParamResponse } from "../../lib/backoffice/removed-param";

type Route = (req: NextRequest) => Promise<Response>;

const call = (route: Route, path: string) =>
  route(new NextRequest(`http://test${path}`));

const reads = () =>
  Object.values(mockPrisma).flatMap((m) => [
    ...m.findMany.mock.calls,
    ...m.count.mock.calls,
    ...m.groupBy.mock.calls,
  ]);

/** Route, a request it answers, the removed parameter with a value it once took, and its replacement. */
const REMOVED: ReadonlyArray<
  readonly [string, Route, string, string, string, string | null]
> = [
  [
    "payments",
    paymentsGet,
    "/api/admin/payments?status=SUCCEEDED",
    "gateway",
    "RAZORPAY",
    null,
  ],
  [
    "payments",
    paymentsGet,
    "/api/admin/payments?status=SUCCEEDED",
    "appointmentType",
    "MENTORSHIP",
    "type",
  ],
  [
    "disputes",
    disputesGet,
    "/api/admin/disputes?state=won",
    "status",
    "OPEN",
    "state",
  ],
  [
    "disputes",
    disputesGet,
    "/api/admin/disputes?state=won",
    "gateway",
    "RAZORPAY",
    null,
  ],
  [
    "payouts",
    payoutsGet,
    "/api/admin/payouts?group=paid",
    "statusIn",
    "PENDING,APPROVED",
    "group",
  ],
  [
    "invoices",
    invoicesGet,
    "/api/admin/invoices?scope=b2c",
    "tab",
    "b2c",
    "scope",
  ],
  [
    "invoices",
    invoicesGet,
    "/api/admin/invoices?scope=b2b",
    "search",
    "acme",
    "q",
  ],
];

const sentence = (parameter: string, use: string | null) =>
  use
    ? `The "${parameter}" parameter was removed. Use "${use}" instead.`
    : `The "${parameter}" parameter was removed and nothing replaced it. Remove it from the request.`;

beforeEach(() => {
  vi.clearAllMocks();
  mockGate.mockResolvedValue({
    session: { user: { id: "op-1", role: "ADMIN" } },
  });
});

describe.each(REMOVED)(
  "%s",
  (_list, route, path, parameter, value, replacement) => {
    it(`refuses ?${parameter}= with a 400 that names ${replacement ?? "no replacement"}, and reads nothing`, async () => {
      const res = await call(route, `${path}&${parameter}=${value}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: sentence(parameter, replacement),
        code: "REMOVED_PARAMETER",
        parameter,
        use: replacement,
      });
      expect(reads()).toEqual([]);
    });

    it(`refuses ?${parameter}= sent with no value`, async () => {
      const res = await call(route, `${path}&${parameter}=`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "REMOVED_PARAMETER",
        parameter,
      });
    });

    it(`answers the same request without ?${parameter}=`, async () => {
      const res = await call(route, path);
      expect(res.status).toBe(200);
      expect(reads().length).toBeGreaterThan(0);
    });

    it(`leaves a caller the list does not admit with the gate's answer, whatever it sends`, async () => {
      mockGate.mockResolvedValue({
        error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
      });
      const res = await call(route, `${path}&${parameter}=${value}`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Forbidden" });
    });
  },
);

describe("parameters that are still read", () => {
  it("refunds still filter by gateway", async () => {
    const res = await call(refundsGet, "/api/admin/refunds?gateway=RAZORPAY");
    expect(res.status).toBe(200);
    expect(mockPrisma.refund.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentGateway: "RAZORPAY" }),
      }),
    );
  });

  it("payouts take `tab` as the page's own parameter and a single status", async () => {
    expect(
      (await call(payoutsGet, "/api/admin/payouts?tab=payouts&status=PENDING"))
        .status,
    ).toBe(200);
  });
});

describe("removedParamResponse", () => {
  const removed = { old: "replacement", gone: null };

  it("answers null for a request that sends no removed parameter", () => {
    expect(
      removedParamResponse(
        new URLSearchParams("replacement=1&page=2"),
        removed,
      ),
    ).toBeNull();
  });

  it("names the first removed parameter the request sends", async () => {
    const res = removedParamResponse(
      new URLSearchParams("gone=1&old=2"),
      removed,
    );
    expect(res?.status).toBe(400);
    expect(await res?.json()).toEqual({
      error: 'The "old" parameter was removed. Use "replacement" instead.',
      code: "REMOVED_PARAMETER",
      parameter: "old",
      use: "replacement",
    });
  });
});
