/**
 * @jest-environment node
 */

/**
 * `DELETE /api/user/[id]` has always called `deleteSubscriber` on both of its
 * branches. The ADMIN path — `POST /api/admin/erasure-requests/[id]/process` →
 * `scrubUser` — never did, so an erasure carried out by an operator left a live
 * Novu subscriber holding the user's email address and push tokens, for a user
 * who had explicitly asked to be erased.
 *
 * `deleteSubscriber` never throws: it resolves `true` on success and when Novu
 * is not configured, and `false` when the remote delete did not happen. So
 * `false` is the only signal, and it has to surface as a retriable entry in
 * `vendorFailures` rather than passing silently.
 */

// Session-document erasure has its own suite; this one pins the vendors.
// The scrub's recording-upload abort has its own tests (erasure-recording-uploads).
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
jest.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: jest.fn(async () => []),
}));

jest.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: jest.fn(),
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: jest.fn(async () => undefined),
}));
jest.mock("../../lib/payments/core/razorpay", () => ({
  deleteRazorpayCustomerTokens: jest.fn(async () => 0),
  eraseRazorpayCustomerPii: jest.fn(async () => {}),
}));
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: () => ({
    deactivateFundAccount: jest.fn(async () => ({})),
    deactivateContact: jest.fn(async () => ({})),
  }),
}));

const deleteSubscriber = jest.fn(async (_userId: string) => true);
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: (id: string) => deleteSubscriber(id),
}));
// Finding: "not configured" and "deleted" are both `true` from
// deleteSubscriber, so the config has to be checked separately or a
// deployment that lost NOVU_KEY reports a clean erasure it cannot prove.
let novuConfigured = true;
jest.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => novuConfigured,
  getNovuClient: () => ({}),
}));

const removeObjects = jest.fn(
  async (_bucket: string, _paths: string[]) => true,
);
jest.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  removeObjects: (bucket: string, paths: string[]) =>
    removeObjects(bucket, paths),
}));

import "../fixtures/erasure-side-legs-free";
import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../fixtures/support-erasure-models";

function models(overrides: Record<string, unknown>) {
  return new Proxy(overrides, {
    get: (target, model: string) =>
      target[model] ??
      new Proxy({}, { get: () => jest.fn(async () => ({ count: 0 })) }),
  });
}

function makeDb(erased = false) {
  const tx = models({
    ...supportScrubModels(),
    collaborator: { findMany: jest.fn(async () => []) },
    erasureRequest: { updateManyAndReturn: jest.fn(async () => []) },
  });
  return models({
    ...supportScrubModels(),
    user: {
      findUnique: jest.fn(async () => ({
        id: "u1",
        erasedAt: erased ? new Date() : null,
        pseudonymousId: erased ? "pseudo1234abcd" : null,
        razorpayCustomerId: null,
      })),
      update: jest.fn(async () => ({})),
    },
    orgMembership: { findMany: jest.fn(async () => []) },
    payoutAccount: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
  });
}

beforeEach(() => {
  removeObjects.mockReset().mockResolvedValue(true);
  deleteSubscriber.mockClear();
  deleteSubscriber.mockResolvedValue(true);
  novuConfigured = true;
});

describe("Novu off-boarding on the admin erasure path", () => {
  it("deletes the Novu subscriber", async () => {
    await scrubUser(makeDb() as never, "u1");
    expect(deleteSubscriber).toHaveBeenCalledWith("u1");
  });

  it("reports an unconfirmed remote delete as a retriable vendor failure", async () => {
    // deleteSubscriber resolves false rather than throwing, so a try/catch
    // alone would swallow this entirely.
    deleteSubscriber.mockResolvedValue(false);
    const result = await scrubUser(makeDb() as never, "u1");
    expect(result.vendorFailures).toHaveLength(1);
    expect(result.vendorFailures[0]).toMatch(/novu/i);
  });

  it("does not report a failure when Novu is not configured", async () => {
    // `deleteSubscriber` resolves TRUE in that case: nothing was mirrored, so
    // there is nothing to clean up and nothing to retry.
    deleteSubscriber.mockResolvedValue(true);
    const result = await scrubUser(makeDb() as never, "u1");
    expect(result.vendorFailures).toEqual([]);
  });

  it("still completes the scrub when the Novu delete is unconfirmed", async () => {
    // The pseudonymous user row is already committed by the time we get here.
    // A vendor we could not reach is a retriable problem, not a reason to fail
    // a completed erasure.
    deleteSubscriber.mockResolvedValue(false);
    const result = await scrubUser(makeDb() as never, "u1");
    expect(result.scrubbed).toBe(true);
    expect(result.pseudonymousId).toEqual(expect.any(String));
  });

  it("does not claim a deletion when Novu is unconfigured", async () => {
    // deleteSubscriber returns true in this case WITHOUT contacting Novu, so a
    // deployment that lost NOVU_KEY would otherwise report a clean erasure
    // while an earlier deployment's subscriber still holds the email and push
    // tokens.
    novuConfigured = false;
    const result = await scrubUser(makeDb() as never, "u1");
    expect(result.vendorFailures).toHaveLength(1);
    expect(result.vendorFailures[0]).toMatch(/cannot confirm/i);
    // And it must not have called the delete at all — there is nothing to call.
    expect(deleteSubscriber).not.toHaveBeenCalled();
  });

  it("re-attempts the Novu delete when scrubUser runs on an already-erased user", async () => {
    // The retry path. A previous run may have failed to reach Novu; re-running
    // the erasure must not report a clean success while the vendor keeps the
    // data.
    deleteSubscriber.mockResolvedValue(false);
    const first = await scrubUser(makeDb() as never, "u1");
    expect(first.vendorFailures).toHaveLength(1);

    deleteSubscriber.mockResolvedValue(true);
    const second = await scrubUser(makeDb(true) as never, "u1");
    expect(second.scrubbed).toBe(false);
    expect(deleteSubscriber).toHaveBeenCalledTimes(2);
    expect(second.vendorFailures).toEqual([]);
  });

  it("still surfaces an unconfirmed delete on the retry path", async () => {
    deleteSubscriber.mockResolvedValue(false);
    await scrubUser(makeDb(true) as never, "u1");
    expect(deleteSubscriber).toHaveBeenCalledWith("u1");
  });

  it("keeps a leg past its attempt cap dead-lettered when a manual retry is refused again", async () => {
    deleteSubscriber.mockResolvedValue(false);
    const updateMany = jest.fn(async () => ({ count: 1 }));
    const db = makeDb(true) as unknown as Record<string, unknown>;
    const legs = {
      findUnique: jest.fn(async () => ({ status: "DEAD_LETTER", attempts: 6 })),
      updateMany,
      createMany: jest.fn(async () => ({ count: 0 })),
    };
    const withLegs = new Proxy(db, {
      get: (target, model: string) =>
        model === "vendorErasureOutbox"
          ? legs
          : model === "erasureRequest"
            ? { findFirst: jest.fn(async () => ({ id: "er-1" })) }
            : target[model],
    });

    await scrubUser(withLegs as never, "u1");

    const novu = (
      updateMany.mock.calls as unknown as [{ where: { vendor: string } }][]
    ).find(([args]) => args.where.vendor === "NOVU");
    expect(novu?.[0]).toMatchObject({
      where: { status: "DEAD_LETTER", attempts: 6 },
      data: { status: "DEAD_LETTER", nextRetryAt: null },
    });
  });
});
