/**
 * @vitest-environment node
 */

/**
 * Every door that creates or pays for a booking or purchase refuses an account
 * that has not finished onboarding.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const lookupSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-session-lookup", () => ({
  lookupSession: () => lookupSession(),
}));
vi.mock("next/headers.js", () => ({ headers: async () => new Headers() }));
vi.mock("server-only", () => ({}));

import { NextRequest } from "next/server";
import { requireApiAuth } from "@/lib/auth-helpers";
import { POST as requestAgain } from "@/app/api/bookings/[bookingId]/request-again/route";
import { POST as checkout } from "@/app/api/checkout/route";
import { POST as claimProduct } from "@/app/api/digital-products/[productId]/claim/route";
import { POST as buyProduct } from "@/app/api/digital-products/[productId]/purchase/route";
import { POST as rebook } from "@/app/api/incidents/remedies/[remedyId]/rebook/route";
import { POST as payOrgInvoice } from "@/app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route";
import { POST as topUpWallet } from "@/app/api/organizations/[orgId]/billing-account/wallet/top-ups/route";
import { POST as payOverage } from "@/app/api/overage/[overageEventId]/order/route";
import { POST as requestApproval } from "@/app/api/scheduling/request-for-approval/route";
import { POST as requestTrial } from "@/app/api/trials/route";

const signIn = (user: Record<string, unknown>) =>
  lookupSession.mockResolvedValue({
    kind: "found",
    session: {
      session: { id: "s1" },
      user: { id: "u1", role: "USER", banned: false, ...user },
    },
  });

const post = () =>
  new NextRequest("https://x.test/api", { method: "POST", body: "{}" });
const params = Promise.resolve({
  bookingId: "b1",
  productId: "p1",
  remedyId: "r1",
  overageEventId: "o1",
  orgId: "org1",
  invoiceId: "i1",
});

const DOORS: [string, () => Promise<Response>][] = [
  ["a trial", () => requestTrial(post())],
  ["a request for approval", () => requestApproval(post())],
  ["checkout, for seats and organisation funding too", () => checkout(post())],
  ["request again", () => requestAgain(post(), { params })],
  ["a digital product purchase", () => buyProduct(post(), { params })],
  ["a free product claim", () => claimProduct(post(), { params })],
  ["a member's overage payment", () => payOverage(post(), { params })],
  ["a rebooked session", () => rebook(post(), { params })],
  [
    "an organisation's invoice payment",
    () => payOrgInvoice(post(), { params }),
  ],
  ["an organisation's wallet top-up", () => topUpWallet(post(), { params })],
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("doors that book or buy", () => {
  it.each(DOORS)(
    "refuse %s before onboarding is finished",
    async (_door, call) => {
      signIn({ onboardingCompleted: false });

      const res = await call();

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({
        code: "ONBOARDING_REQUIRED",
      });
    },
  );
});

describe("requireApiAuth({ onboarded: true })", () => {
  it("refuses a member an SSO sign-in joined who has not passed the gate", async () => {
    signIn({
      onboardingCompleted: false,
      learnerProfileId: "learner-1",
      organizationMemberships: [{ organizationId: "org-1", status: "ACTIVE" }],
    });

    const { error } = await requireApiAuth({ onboarded: true });

    expect(error?.status).toBe(403);
  });

  it("passes an onboarded account", async () => {
    signIn({ onboardingCompleted: true });

    const { session } = await requireApiAuth({ onboarded: true });

    expect(session?.user.id).toBe("u1");
  });

  it("passes a back-office account, which never runs onboarding", async () => {
    signIn({
      role: "STAFF",
      onboardingCompleted: false,
      twoFactorEnabled: true,
    });

    expect((await requireApiAuth({ onboarded: true })).error).toBeUndefined();
  });

  it("asks nothing of routes that do not opt in, such as account deletion", async () => {
    signIn({ onboardingCompleted: false });

    expect((await requireApiAuth()).error).toBeUndefined();
  });
});
