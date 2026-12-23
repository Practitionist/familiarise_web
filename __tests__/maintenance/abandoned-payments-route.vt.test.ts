/**
 * @vitest-environment node
 */

/**
 * The `abandoned-payments` door hands each of its three passes its bite and the
 * request's start instant, so every pass measures its start deadline from the
 * same clock.
 */

import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("@sentry/nextjs", async () =>
  (
    await vi.importActual<typeof import("../fixtures/cleanup-door-mocks.vt")>(
      "../fixtures/cleanup-door-mocks.vt",
    )
  ).quietSentry(),
);
vi.mock("../../lib/maintenance-cron", async () =>
  (
    await vi.importActual<typeof import("../fixtures/cleanup-door-mocks.vt")>(
      "../fixtures/cleanup-door-mocks.vt",
    )
  ).noMaintenance(),
);

vi.mock("../../scripts/payments/cleanup-abandoned-payments", () => ({
  cleanupAbandonedPayments: vi.fn(),
  cleanupExpiredApprovalPendingPayments: vi.fn(),
  remindApprovalPaymentsDue: vi.fn(),
}));

import type { NextRequest } from "next/server";

import { POST } from "../../app/api/cleanup/[job]/route";
import {
  cleanupAbandonedPayments,
  cleanupExpiredApprovalPendingPayments,
  remindApprovalPaymentsDue,
} from "../../scripts/payments/cleanup-abandoned-payments";

const passes = [
  cleanupAbandonedPayments,
  cleanupExpiredApprovalPendingPayments,
  remindApprovalPaymentsDue,
] as unknown as Mock[];
const SECRET = "test-cron-secret";

function request(query: string): NextRequest {
  const headers = new Headers({ authorization: `Bearer ${SECRET}` });
  return {
    headers,
    nextUrl: new URL(`http://localhost/api/cleanup/abandoned-payments${query}`),
  } as unknown as NextRequest;
}

describe("POST /api/cleanup/abandoned-payments", () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...OLD_ENV, CRON_SECRET: SECRET };
    for (const pass of passes) {
      pass.mockResolvedValue({
        success: true,
        cleanedCount: 0,
        skippedCount: 0,
        errorCount: 0,
        totalProcessed: 0,
        errors: [],
      });
    }
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  it("gives every pass its bite and one shared start instant", async () => {
    const res = await POST(request("?limit=10"), {
      params: Promise.resolve({ job: "abandoned-payments" }),
    });

    expect(res.status).toBe(200);
    const options = passes.map((pass) => pass.mock.calls[0][0]);
    expect(options.map((o) => o.limit)).toEqual([4, 3, 3]);
    expect(options[0].startedAt).toEqual(expect.any(Number));
    expect(options[1].startedAt).toBe(options[0].startedAt);
    expect(options[2].startedAt).toBe(options[0].startedAt);
  });
});
