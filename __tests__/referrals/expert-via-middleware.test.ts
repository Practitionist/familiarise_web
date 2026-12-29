/**
 * @vitest-environment node
 */

// The middleware remembers an expert's `?via=` token, checked for shape only, on the
// expert, plan and product pages; checkout and the product purchase verify it.

import { expect, it, vi } from "vitest";
vi.mock("../../lib/maintenance-edge", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-edge")>(
    "../../lib/maintenance-edge",
  )),
  getMaintenanceState: async () => ({
    phase: "OFF",
    reason: null,
    estimatedEnd: null,
    bypassSecret: null,
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  getClientIp: () => "203.0.113.1",
  isBypassableIp: () => false,
  ssoDomainCheckLimiter: undefined,
  sessionMgmtLimiter: undefined,
  searchLimiter: undefined,
  eligibilityLimiter: undefined,
  newsletterLimiter: undefined,
  availabilityLimiter: undefined,
  availabilityGridLimiter: undefined,
  orgWalletTopUpLimiter: undefined,
  inviteAcceptIpLimiter: undefined,
  mobileApiIpLimiter: undefined,
  streamJoinLimiter: undefined,
  streamApiLimiter: undefined,
}));

import { NextRequest } from "next/server";
import { isExpertShareAttributionPath, middleware } from "../../middleware";
import { EXPERT_VIA_COOKIE } from "../../lib/referrals/attribution-token-shape";

const TOKEN = `cp_owner.1764900000.${"A".repeat(43)}`;

const visit = (path: string, cookie?: string) =>
  middleware(
    new NextRequest(`http://localhost${path}`, {
      headers: cookie ? { cookie: `${EXPERT_VIA_COOKIE}=${cookie}` } : {},
    }),
  );

it("treats the product pages as share-link pages beside the expert and plan pages", () => {
  expect(isExpertShareAttributionPath("/explore/products/guide-1a2b3c4d")).toBe(
    true,
  );
  expect(isExpertShareAttributionPath("/explore/experts/cp_owner")).toBe(true);
  expect(isExpertShareAttributionPath("/explore/programs/plans/p1")).toBe(true);
  expect(isExpertShareAttributionPath("/explore/products")).toBe(false);
  expect(isExpertShareAttributionPath("/api/digital-products/x")).toBe(false);
});

it("remembers a well-shaped token from a product URL with the plan page's cookie options", async () => {
  const product = await visit(`/explore/products/guide-1a2b3c4d?via=${TOKEN}`);
  const plan = await visit(`/explore/programs/plans/p1?via=${TOKEN}`);
  const { expires: _productExpiry, ...productCookie } =
    product.cookies.get(EXPERT_VIA_COOKIE) ?? {};
  const { expires: _planExpiry, ...planCookie } =
    plan.cookies.get(EXPERT_VIA_COOKIE) ?? {};
  expect(productCookie).toEqual(planCookie);
  expect(product.cookies.get(EXPERT_VIA_COOKIE)).toMatchObject({
    value: TOKEN,
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: 30 * 24 * 60 * 60,
  });
});

it("sets nothing for a malformed token, and leaves an existing cookie alone without one", async () => {
  const malformed = await visit(
    "/explore/products/guide-1a2b3c4d?via=not-a-token",
  );
  expect(malformed.cookies.get(EXPERT_VIA_COOKIE)).toBeUndefined();

  const plain = await visit("/explore/products/guide-1a2b3c4d", TOKEN);
  expect(plain.cookies.get(EXPERT_VIA_COOKIE)).toBeUndefined();
  expect(plain.headers.get("set-cookie") ?? "").not.toContain(
    EXPERT_VIA_COOKIE,
  );
});
