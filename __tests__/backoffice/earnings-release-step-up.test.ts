/**
 * @vitest-environment node
 */

/** Letting held pay go needs a fresh sign-in; placing a hold stays quick. */

import { expect, it, vi } from "vitest";
const mockRelease = vi.hoisted(() => vi.fn());
const signedIn = vi.hoisted(() => ({ minutesAgo: 16 }));
vi.mock("@/lib/prisma", () => ({
  default: { $transaction: (run: (tx: object) => unknown) => run({}) },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin-1", role: "ADMIN" },
      session: {
        createdAt: new Date(Date.now() - signedIn.minutesAgo * 60_000),
      },
    },
  }),
}));
vi.mock("@/lib/payments/payouts/earnings-hold-ops", () => ({
  holdEarnings: vi.fn(),
  releaseHeldEarnings: (...args: unknown[]) => mockRelease(...args),
}));

import { NextRequest } from "next/server";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { POST as hold } from "@/app/api/admin/earnings/[id]/hold/route";
import { POST as release } from "@/app/api/admin/earnings/[id]/release/route";

const send = (door: typeof hold, body: object) =>
  door(
    new NextRequest("http://x/api", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "earning-1" }) },
  );

it("refuses a release on a sign-in older than 15 minutes, and reads a hold", async () => {
  const refused = await send(release, { reason: "Checked with the expert" });
  expect(refused.status).toBe(403);
  expect((await refused.json()).code).toBe("REAUTH_REQUIRED");
  expect(mockRelease).not.toHaveBeenCalled();

  // The hold got as far as its body, which gives no reason.
  const read = await send(hold, {});
  expect(read.status).toBe(400);
});

it("still refuses a fresh sign-in while the payment has an open claim", async () => {
  signedIn.minutesAgo = 1;
  mockRelease.mockRejectedValue(
    new OpsRefusal("EARNING_HAS_OPEN_CLAIM", "A refund is still open."),
  );
  const refused = await send(release, { reason: "Checked with the expert" });
  expect(refused.status).toBe(409);
  expect((await refused.json()).code).toBe("EARNING_HAS_OPEN_CLAIM");
});
