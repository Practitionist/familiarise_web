/**
 * @vitest-environment node
 */

/**
 * The scheduled payout runs report the stop switch once per run on either rail: a batch whose
 * organisation side met the stop says so, and a stopped disbursement run that leaves only
 * organisation payouts held is parked with their count, while an empty queue stays quiet.
 */
import { beforeEach, expect, it, vi } from "vitest";
const mockSlice = vi.hoisted(() => vi.fn());
const mockOrgBatches = vi.hoisted(() => vi.fn());
const mockProcessApproved = vi.hoisted(() => vi.fn());
const mockProcessOrg = vi.hoisted(() => vi.fn());
const mockRetries = vi.hoisted(() => vi.fn());
const mockControls = vi.hoisted(() => ({ payoutsStopped: false }));
const mockCounts = vi.hoisted(() => ({ expert: 0, org: 0 }));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: { count: async () => mockCounts.expert },
    organizationPayout: { count: async () => mockCounts.org },
  },
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (
    _name: string,
    _opts: unknown,
    fn: (ctx: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
}));
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
vi.mock("../../lib/payments/payouts/payout-service", () => ({
  APPROVED_PAYOUT_WHERE: {},
  REQUEST_PAYOUT_RUN_BOUNDS: {},
  createPayoutBatchSlice: (...a: unknown[]) => mockSlice(...a),
  mintTransientRetries: (...a: unknown[]) => mockRetries(...a),
  processApprovedPayouts: (...a: unknown[]) => mockProcessApproved(...a),
}));
vi.mock("../../lib/payments/payouts/org-payout-service", () => ({
  createOrgPayoutBatches: (...a: unknown[]) => mockOrgBatches(...a),
  processPendingOrgPayouts: (...a: unknown[]) => mockProcessOrg(...a),
  pendingOrgPayoutWhere: () => ({}),
}));
vi.mock("../../lib/payments/payouts/payout-controls", () => ({
  readPayoutControls: async () => ({ ...mockControls }),
}));

import {
  runCreatePayoutBatches,
  runProcessPayouts,
} from "../../lib/payments/payouts/scheduled-runs";

const orgBatch = (over: Record<string, unknown> = {}) => ({
  success: true,
  orgsScanned: 0,
  payoutsCreated: 0,
  payoutsAlreadyExisted: 0,
  totalAmount: 0,
  skippedNotEligible: 0,
  failed: 0,
  remaining: 0,
  stopped: false,
  errors: [],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockControls.payoutsStopped = false;
  mockCounts.expert = 0;
  mockCounts.org = 0;
  mockSlice.mockResolvedValue({
    batchId: "batch_1",
    minted: 0,
    failed: 0,
    remaining: 0,
    stopped: false,
    capSplits: { payouts: 0, leftPaise: 0 },
  });
  mockOrgBatches.mockResolvedValue(orgBatch());
  mockProcessApproved.mockResolvedValue([]);
  mockProcessOrg.mockResolvedValue({ scanned: 0, advanced: 0, errors: [] });
  mockRetries.mockResolvedValue({
    minted: 0,
    skipped: 0,
    failed: 0,
    stopped: false,
  });
});

it("a batch whose organisation side met the stop reports it", async () => {
  mockOrgBatches.mockResolvedValue(orgBatch({ stopped: true }));
  const run = await runCreatePayoutBatches({ limit: 10 });
  expect(run.notice).toBe("payouts are stopped; the batch minted nothing more");
});

it("a stopped run that leaves only organisation payouts held is parked with their count", async () => {
  mockControls.payoutsStopped = true;
  mockCounts.org = 3;
  const run = await runProcessPayouts({ limit: 5 });
  expect(run).toMatchObject({
    success: true,
    notice:
      "payouts stopped by an administrator; 3 APPROVED payout(s) wait (0 expert, 3 organisation)",
    errors: [],
  });
});

it("a stopped run with nothing waiting on either rail stays quiet", async () => {
  mockControls.payoutsStopped = true;
  const run = await runProcessPayouts({ limit: 5 });
  expect(run).toMatchObject({ success: true, notice: null, errors: [] });
});

it("a stop that commits while retries are minted parks the run instead of reporting a lock or balance fault", async () => {
  mockCounts.expert = 2;
  mockRetries.mockImplementation(async () => {
    mockControls.payoutsStopped = true;
    return { minted: 0, skipped: 0, failed: 0, stopped: true };
  });
  const run = await runProcessPayouts({ limit: 5 });
  expect(run).toMatchObject({
    success: true,
    notice:
      "payouts stopped by an administrator; 2 APPROVED payout(s) wait (2 expert, 0 organisation)",
    errors: [],
  });
});
