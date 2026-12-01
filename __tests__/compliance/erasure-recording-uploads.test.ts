/**
 * @jest-environment node
 */

// Erasure aborts the erased host's live recording uploads in the scrub
// transaction, then releases their R2 storage after commit.
const events: string[] = [];
const r2 = {
  abort: jest.fn(async () => {
    events.push("r2:abort");
    return { success: true } as { success: boolean; error?: string };
  }),
  remove: jest.fn(async () => {
    events.push("r2:delete");
    return { success: true };
  }),
};
jest.mock("../../lib/storage/r2-client", () => ({
  ...jest.requireActual("../../lib/storage/r2-client"),
  abortR2MultipartUpload: () => r2.abort(),
  deleteR2Object: () => r2.remove(),
}));
const reportSentryError = jest.fn();
jest.mock("../../lib/observability/report", () => ({
  ...jest.requireActual("../../lib/observability/report"),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));
jest.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: jest.fn(),
}));
jest.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: jest.fn(async () => []),
  purgeErasedCreatorFiles: jest.fn(async () => []),
}));
jest.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: jest.fn(async () => []),
}));

jest.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: jest.fn(),
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: jest.fn(async () => undefined),
}));
const vendor = {
  deleteTokens: jest.fn(async (_customerId: string) => 0),
  deactivateFundAccount: jest.fn(async () => ({})),
  deactivateContact: jest.fn(async () => ({})),
};
const erasePii = jest.fn(async (_customerId: string, _userId: string) => {});
jest.mock("../../lib/payments/core/razorpay", () => ({
  deleteRazorpayCustomerTokens: (id: string) => vendor.deleteTokens(id),
  eraseRazorpayCustomerPii: (id: string, userId: string) =>
    erasePii(id, userId),
}));
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: () => vendor,
}));
// `scrubUser` also off-boards Novu, so this test has to stub it or it reaches
// the real client and reports a vendor failure for a mocked-out scenario.
// The Novu path has its own coverage in erasure-novu-offboarding.test.ts.
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: jest.fn(async () => true),
}));
// `scrubUser` checks `isNovuConfigured()` before trusting `deleteSubscriber`'s
// boolean, because an unconfigured runtime cannot confirm anything. Mocking
// only the subscriber module leaves the real config check running, so the test
// silently depends on whether NOVU_KEY happens to be set in the environment
// that is running it — which is how it passed locally and failed in CI.
jest.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
  validateNovuConfig: () => {},
}));

import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../fixtures/support-erasure-models";

function models(overrides: Record<string, unknown>) {
  return new Proxy(overrides, {
    get: (target, model: string) =>
      target[model] ??
      new Proxy({}, { get: () => jest.fn(async () => ({ count: 0 })) }),
  });
}

const aborted = [
  { id: "s-1", storageKey: "recordings/r-1/upload-s-1.mp4", r2UploadId: "u-1" },
  { id: "s-2", storageKey: "recordings/r-2/upload-s-2.mp4", r2UploadId: "u-2" },
];
const abortUploads = jest.fn(async () => {
  events.push("tx:abort-uploads");
  return aborted;
});
const tx = models({
  ...supportScrubModels(),
  multipartUpload: { updateManyAndReturn: abortUploads },
  collaborator: { findMany: jest.fn(async () => []) },
  erasureRequest: { findFirst: jest.fn(async () => null) },
});
const db = models({
  user: {
    findUnique: jest.fn(async () => ({
      id: "u1",
      erasedAt: null,
      pseudonymousId: null,
      razorpayCustomerId: null,
    })),
    update: jest.fn(async () => ({})),
  },
  membership: { findMany: jest.fn(async () => []) },
  payoutAccount: { findMany: jest.fn(async () => []) },
  $transaction: jest.fn(async (fn: (t: unknown) => unknown) => {
    events.push("tx:begin");
    const result = await fn(tx);
    events.push("tx:commit");
    return result;
  }),
});

beforeEach(() => {
  jest.clearAllMocks();
  events.length = 0;
});

it("CASes the erased host's OPEN and ASSEMBLED uploads to ABORTED in the scrub, and releases R2 after commit", async () => {
  const result = await scrubUser(db as never, "u1");

  expect(abortUploads).toHaveBeenCalledWith({
    where: {
      uploadedById: "u1",
      purpose: "SESSION_RECORDING",
      status: { in: ["OPEN", "ASSEMBLED"] },
    },
    data: { status: "ABORTED" },
    select: { id: true, storageKey: true, r2UploadId: true },
  });
  const commit = events.indexOf("tx:commit");
  expect(events.indexOf("tx:abort-uploads")).toBeLessThan(commit);
  expect(events.slice(commit + 1)).toEqual([
    "r2:abort",
    "r2:delete",
    "r2:abort",
    "r2:delete",
  ]);
  expect(result.vendorFailures).toEqual([]);
});

it("reports storage it could not release once, as one erasure failure line", async () => {
  r2.abort.mockResolvedValue({ success: false, error: "R2 down" });

  const result = await scrubUser(db as never, "u1");

  expect(result.vendorFailures).toContain(
    "recording_uploads: 2 upload(s) not confirmed deleted from R2",
  );
  expect(
    reportSentryError.mock.calls.filter(
      ([, opts]) =>
        (opts as { op?: string }).op === "scrubUser.releaseRecordingUploads",
    ),
  ).toHaveLength(1);
});
