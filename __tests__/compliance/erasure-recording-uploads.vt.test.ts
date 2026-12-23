/**
 * @vitest-environment node
 */

// Erasure aborts the erased user's live uploads (recordings and product
// files) in the scrub transaction, then releases their R2 storage after
// commit, each in its purpose's bucket; the retry releases ABORTED ones.
import { beforeEach, expect, it, vi } from "vitest";
process.env.R2_DIGITAL_PRODUCTS_BUCKET = "test-products";
const events: string[] = vi.hoisted(() => []);
type R2Opts = { key: string; bucket?: string };
const r2 = vi.hoisted(() => ({
  abort: vi.fn(async (_opts: R2Opts) => {
    events.push("r2:abort");
    return { success: true } as { success: boolean; error?: string };
  }),
  remove: vi.fn(async (_opts: R2Opts) => {
    events.push("r2:delete");
    return { success: true };
  }),
}));
// Every other R2 call rejects: nothing here may reach R2.
// The kept-records legs have their own database suite.
vi.mock(
  "../../lib/compliance/erasure/kept-records",
  async () =>
    await vi.importActual<typeof import("../fixtures/kept-records-stub.vt")>(
      "../fixtures/kept-records-stub.vt",
    ),
);
vi.mock("../../lib/storage/r2-client", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/storage/r2-client")
  >("../../lib/storage/r2-client");
  return {
    ...Object.fromEntries(
      Object.entries(actual).map(([name, value]) => [
        name,
        typeof value === "function" && !name.endsWith("Error")
          ? vi.fn(async () => {
              throw new Error(`R2 ${name} reached in a test`);
            })
          : value,
      ]),
    ),
    abortR2MultipartUpload: (opts: R2Opts) => r2.abort(opts),
    deleteR2Object: (opts: R2Opts) => r2.remove(opts),
  };
});
vi.mock(
  "../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/profile-files-erasure-stub.vt")
    >("../fixtures/profile-files-erasure-stub.vt"),
);
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));
// These legs have their own suite, on Postgres.
vi.mock("../../lib/compliance/erasure/own-words", () => ({
  clearBookingWords: vi.fn(async () => []),
  scrubUnbookedWordsTx: vi.fn(),
  scrubUnbookedPlansTx: vi.fn(),
}));
vi.mock("../../lib/compliance/erasure/tax-and-referral", () => ({
  scrubTaxIdentityTx: vi.fn(),
  retireReferralCodeTx: vi.fn(),
}));
vi.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: vi.fn(),
}));
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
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
  deleteTokens: vi.fn(async (_customerId: string) => 0),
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

import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../fixtures/support-erasure-models.vt";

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

const aborted = [
  {
    id: "s-1",
    purpose: "SESSION_RECORDING",
    storageKey: "recordings/r-1/upload-s-1.mp4",
    r2UploadId: "u-1",
  },
  {
    id: "s-2",
    purpose: "SESSION_RECORDING",
    storageKey: "recordings/r-2/upload-s-2.mp4",
    r2UploadId: "u-2",
  },
];
const abortUploads = vi.fn(async () => {
  events.push("tx:abort-uploads");
  return aborted;
});
const tx = models({
  ...supportScrubModels(),
  multipartUpload: { updateManyAndReturn: abortUploads },
  collaborator: { findMany: vi.fn(async () => []) },
  erasureRequest: { updateManyAndReturn: vi.fn(async () => []) },
});
const erasedUser = vi.fn(async function () {
  return {
    id: "u1",
    erasedAt: null as Date | null,
    pseudonymousId: null as string | null,
    razorpayCustomerId: null,
  };
});
let abortedRows: typeof aborted = [];
/** When the scrub aborted them: past the window a late completion could use. */
let abortedAt = new Date(0);
const retryUploads = {
  findMany: vi.fn(async () => abortedRows),
  // A session opened while the scrub ran is aborted by the retry too.
  updateManyAndReturn: vi.fn(async () => []),
  deleteMany: vi.fn(
    async ({
      where,
    }: {
      where: { id: { in: string[] }; updatedAt: { lt: Date } };
    }) => {
      const gone = (r: { id: string }) =>
        where.id.in.includes(r.id) && abortedAt < where.updatedAt.lt;
      const before = abortedRows.length;
      abortedRows = abortedRows.filter((r) => !gone(r));
      return { count: before - abortedRows.length };
    },
  ),
};
const db = models({
  user: {
    findUnique: erasedUser,
    update: vi.fn(async function () {
      return {};
    }),
  },
  multipartUpload: retryUploads,
  supportCaseAttachment: { findMany: vi.fn(async () => []) },
  orgMembership: { findMany: vi.fn(async () => []) },
  payoutAccount: { findMany: vi.fn(async () => []) },
  $transaction: vi.fn(async (fn: (t: unknown) => unknown) => {
    events.push("tx:begin");
    const result = await fn(tx);
    events.push("tx:commit");
    return result;
  }),
});

beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  abortedAt = new Date(0);
  r2.abort.mockImplementation(async () => {
    events.push("r2:abort");
    return { success: true };
  });
});

it("CASes the erased user's OPEN and ASSEMBLED uploads of either purpose to ABORTED in the scrub, and releases R2 after commit", async () => {
  const result = await scrubUser(db as never, "u1");

  expect(abortUploads).toHaveBeenCalledWith({
    where: {
      // Their own uploads, and anyone's recording of a 1:1 session they were in.
      OR: [{ uploadedById: "u1" }, { occurrence: expect.anything() }],
      status: { in: ["OPEN", "ASSEMBLED"] },
    },
    data: { status: "ABORTED" },
    select: expect.objectContaining({ id: true, storageKey: true }),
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
    "multipart_uploads: 2 upload(s) not confirmed deleted from R2",
  );
  expect(
    reportSentryError.mock.calls.filter(
      ([, opts]) => (opts as { op?: string }).op === "scrubUser.releaseUploads",
    ),
  ).toHaveLength(1);
});

it("releases a creator's in-flight product upload in the digital products bucket", async () => {
  abortUploads.mockResolvedValueOnce([
    {
      id: "s-3",
      purpose: "PRODUCT_ASSET",
      storageKey: "products/p-1/l-1/a-1.mp4",
      r2UploadId: "u-3",
    },
    aborted[0],
  ]);

  const result = await scrubUser(db as never, "u1");

  expect(result.vendorFailures).toEqual([]);
  expect(r2.abort.mock.calls.map(([opts]) => [opts.key, opts.bucket])).toEqual([
    ["products/p-1/l-1/a-1.mp4", "test-products"],
    ["recordings/r-1/upload-s-1.mp4", undefined],
  ]);
  expect(r2.remove.mock.calls.map(([opts]) => opts.bucket)).toEqual([
    "test-products",
    undefined,
  ]);
});

it("the retry releases the erased user's ABORTED sessions and deletes their rows, then has none left", async () => {
  erasedUser.mockResolvedValue({
    id: "u1",
    erasedAt: new Date(),
    pseudonymousId: "pseudo",
    razorpayCustomerId: null,
  });
  abortedRows = [...aborted];

  const retry = await scrubUser(db as never, "u1");

  expect(retry.scrubbed).toBe(false);
  expect(retry.vendorFailures).toEqual([]);
  expect(retryUploads.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      // A REJECTED upload's object is deleted best-effort when it is refused.
      where: expect.objectContaining({
        status: { in: ["ABORTED", "REJECTED"] },
      }),
    }),
  );
  expect(r2.abort).toHaveBeenCalledTimes(2);
  expect(abortedRows).toEqual([]);

  r2.abort.mockClear();
  const again = await scrubUser(db as never, "u1");

  expect(again.vendorFailures).toEqual([]);
  expect(r2.abort).not.toHaveBeenCalled();
});

it("keeps the row of an upload aborted inside the late-write window, so the next pass deletes its object again", async () => {
  erasedUser.mockResolvedValue({
    id: "u1",
    erasedAt: new Date(),
    pseudonymousId: "pseudo",
    razorpayCustomerId: null,
  });
  abortedRows = [aborted[0]];
  abortedAt = new Date();

  await scrubUser(db as never, "u1");
  expect(abortedRows).toEqual([aborted[0]]);

  abortedAt = new Date(Date.now() - 4 * 60 * 60 * 1000);
  r2.remove.mockClear();
  await scrubUser(db as never, "u1");

  expect(r2.remove).toHaveBeenCalledTimes(1);
  expect(abortedRows).toEqual([]);
});

it("the retry releases an erased creator's ABORTED product session in the digital products bucket", async () => {
  erasedUser.mockResolvedValue({
    id: "u1",
    erasedAt: new Date(),
    pseudonymousId: "pseudo",
    razorpayCustomerId: null,
  });
  abortedRows = [
    {
      id: "s-3",
      purpose: "PRODUCT_ASSET",
      storageKey: "products/p-1/l-1/a-1.mp4",
      r2UploadId: "u-3",
    },
  ];

  const retry = await scrubUser(db as never, "u1");

  expect(retry.vendorFailures).toEqual([]);
  expect(r2.abort.mock.calls.map(([opts]) => [opts.key, opts.bucket])).toEqual([
    ["products/p-1/l-1/a-1.mp4", "test-products"],
  ]);
  expect(r2.remove.mock.calls.map(([opts]) => opts.bucket)).toEqual([
    "test-products",
  ]);
  expect(abortedRows).toEqual([]);
});
