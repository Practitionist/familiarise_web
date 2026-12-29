/**
 * @vitest-environment node
 */

// #1771 rows 1 and 5 — erasure deletes saved-card tokens, deactivates the
// RazorpayX objects, nulls the masked bank fields and keeps the rzp ids.
// Session-document erasure has its own suite; this one pins the vendors.
// Digital product erasure has its own suite; this scrub owns no products.
// The scrub's recording-upload abort has its own tests (erasure-recording-uploads).
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
import { expect, it, vi } from "vitest";
vi.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: vi.fn(async () => []),
}));

vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));
const vendor = vi.hoisted(() => ({
  deleteTokens: vi.fn(async (_customerId: string) => 2),
  deactivateFundAccount: vi.fn(async function () {
    return {};
  }),
  deactivateContact: vi.fn(async function () {
    return {};
  }),
}));
const erasePii = vi.hoisted(() =>
  vi.fn(async (_customerId: string, _userId: string) => {}),
);
vi.mock("../../lib/payments/core/razorpay", () => ({
  deleteRazorpayCustomerTokens: (id: string) => vendor.deleteTokens(id),
  eraseRazorpayCustomerPii: (id: string, userId: string) =>
    erasePii(id, userId),
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: () => vendor,
}));
// `scrubUser` also off-boards Novu, so this test has to stub it or it reaches
// the real client and reports a vendor failure for a mocked-out scenario.
// The Novu path has its own coverage in erasure-novu-offboarding.test.ts.
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: vi.fn(async () => true),
}));
// `scrubUser` checks `isNovuConfigured()` before trusting `deleteSubscriber`'s
// boolean, because an unconfigured runtime cannot confirm anything. Mocking
// only the subscriber module leaves the real config check running, so the test
// silently depends on whether NOVU_KEY happens to be set in the environment
// that is running it — which is how it passed locally and failed in CI.
vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
  validateNovuConfig: () => {},
}));

import "../fixtures/erasure-side-legs-free";
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../fixtures/support-erasure-models";

// Every model answers every call with an empty result unless overridden.
function models(overrides: Record<string, unknown>) {
  return new Proxy(overrides, {
    get: (target, model: string) =>
      target[model] ??
      new Proxy(
        {},
        {
          get: () =>
            vi.fn(async function () {
              return { count: 0 };
            }),
        },
      ),
  });
}

const payoutAccountUpdate = vi.fn(async function () {
  return { count: 1 };
});
const userUpdate = vi.fn(async function () {
  return {};
});
const tx = models({
  ...supportScrubModels(),
  payoutAccount: { updateMany: payoutAccountUpdate },
  collaborator: { findMany: vi.fn(async () => []) },
  erasureRequest: { updateManyAndReturn: vi.fn(async () => []) },
});
const db = models({
  user: {
    findUnique: vi.fn(async function () {
      return {
        id: "u1",
        erasedAt: null,
        pseudonymousId: null,
        razorpayCustomerId: "cust_1",
      };
    }),
    update: userUpdate,
  },
  orgMembership: { findMany: vi.fn(async () => []) },
  payoutAccount: {
    findMany: vi.fn(async () => [
      { id: "pa1", razorpayContactId: "cont_1", razorpayFundAccId: "fa_1" },
    ]),
  },
  $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
});

it("off-boards the payment vendors and keeps only references", async () => {
  const result = await scrubUser(db as never, "u1");

  expect(vendor.deleteTokens).toHaveBeenCalledWith("cust_1");
  expect(erasePii).toHaveBeenCalledWith("cust_1", "u1");
  expect(erasePii.mock.invocationCallOrder[0]).toBeGreaterThan(
    vendor.deleteTokens.mock.invocationCallOrder[0],
  );
  expect(erasePii.mock.invocationCallOrder[0]).toBeLessThan(
    userUpdate.mock.invocationCallOrder[0],
  );
  expect(vendor.deactivateFundAccount).toHaveBeenCalledWith("fa_1");
  expect(vendor.deactivateContact).toHaveBeenCalledWith("cont_1");
  expect(userUpdate).toHaveBeenCalledWith({
    where: { id: "u1" },
    data: { razorpayCustomerId: null },
  });
  const { data } = (
    payoutAccountUpdate.mock.calls as unknown as [{ data: object }][]
  )[0][0];
  expect(data).toEqual({
    accountHolderName: null,
    bankName: null,
    bankRegisteredName: null,
    accountNumberLast4: null,
    ifscCode: null,
    upiId: null,
    pendingValidationId: null,
    pendingValidationAt: null,
  });
  expect(data).not.toHaveProperty("razorpayFundAccId");
  expect(result.vendorFailures).toEqual([]);
});
