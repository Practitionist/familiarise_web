/**
 * Importing this module mocks the boundary of POST /api/checkout for suites that run the
 * real checkout core; import it before the route. Sentry captures reach `captureException`.
 */

import { vi } from "vitest";
const captureException = vi.hoisted(() => vi.fn());
export { captureException };

vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "buyer" } },
    };
  }),
}));
vi.mock("../../lib/redis", () => ({
  __esModule: true,
  default: {},
  withCircuitBreaker: (fn: () => unknown) => fn(),
  createCircuitBreaker: undefined,
  checkRedisHealth: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../lib/payments/checkout/org-funding", () => ({
  resolveOrgFunding: vi.fn(async function (validatedData: unknown) {
    return {
      validatedData,
      organizationId: null,
      organizationName: null,
      programAssignmentId: null,
      fundingProgramId: null,
      callerMembershipId: null,
      referralCreditsDropped: false,
      billingAccountId: null,
      fundingSource: null,
      creditEffectiveLimit: null,
    };
  }),
  readInvoiceExposurePaise: vi.fn(),
  assertWithinInvoiceCreditLimit: vi.fn(),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  checkoutLimiter: { limit: vi.fn() },
}));
vi.mock("../../lib/payments/operations/checkout-replay", () => ({
  replayByIdempotencyKey: vi.fn(async () => null),
  checkoutRequestFingerprint: () => "fp",
}));
vi.mock("../../schemas/checkout", () => ({
  checkoutSchema: { parse: (body: Record<string, unknown>) => ({ ...body }) },
  consumerBuyerStateSchema: { parse: vi.fn() },
}));
vi.mock("../../lib/payments/core/saved-card-customer", () => ({
  savedCardCustomerId: vi.fn(async () => undefined),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => captureException(...a),
  captureMessage: vi.fn(),
  startSpan: (_opts: unknown, fn: () => unknown) => fn(),
  getCurrentScope: () => ({ setTag: vi.fn() }),
  metrics: { count: vi.fn() },
  logger: undefined,
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
