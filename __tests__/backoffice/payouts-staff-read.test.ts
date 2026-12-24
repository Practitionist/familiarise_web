/**
 * @vitest-environment node
 */

/**
 * Owner decision 2026-09-26 — staff read payouts and never decide one: the
 * real matrix admits a STAFF GET and refuses a STAFF approve with 403.
 */

import { expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-session-lookup", () => ({
  lookupSession: async () => ({
    kind: "found",
    // A fully-enrolled staff member: the mandatory-2FA gate in
    // lib/auth-helpers.ts answers 428 for an operator session without it.
    session: {
      user: { id: "staff_1", role: "STAFF", twoFactorEnabled: true },
    },
  }),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/payments/payouts", () => ({}));
vi.mock("../../lib/api/operators", () => ({
  getOperatorPayouts: async () => ({ payouts: [], total: 0 }),
}));

import { NextRequest } from "next/server";
import { GET } from "../../app/api/admin/payouts/route";
import { POST } from "../../app/api/admin/payouts/[id]/route";

it("lets staff list payouts but not approve one", async () => {
  const list = await GET(new NextRequest("https://x.test/api/admin/payouts"));
  expect(list.status).toBe(200);

  const approve = await POST(
    new NextRequest("https://x.test/api/admin/payouts/p1", {
      method: "POST",
      body: JSON.stringify({ action: "approve", reason: "looks right" }),
    }),
    { params: Promise.resolve({ id: "p1" } as never) },
  );
  expect(approve.status).toBe(403);
});
