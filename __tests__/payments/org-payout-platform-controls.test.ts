/**
 * @vitest-environment node
 */

/**
 * Org payouts under platform control: a large payout needs a Familiarise
 * co-approval by someone other than its maker or org approver, a platform hold
 * parks it, verifying a sponsor releases only that sponsor's trust park, one
 * org's batch failure is counted without aborting the run, and a stuck org
 * payout is retried in place only when the gateway confirms it holds none.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Enough of Prisma's WHERE to drive one in-memory payout row. */
function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === null) return (row[k] ?? null) === null;
    if (v && typeof v === "object" && !(v instanceof Date)) {
      const op = v as { in?: unknown[]; not?: unknown; lt?: Date };
      if (op.in) return op.in.includes(row[k]);
      if ("not" in op)
        return op.not === null ? (row[k] ?? null) !== null : true;
      if (op.lt) return (row[k] as Date) < op.lt;
    }
    return row[k] === v;
  });
}

let payout: Row;
let actorId = vi.hoisted(() => "admin_1");

// The items a person answers are read on real Postgres in payout-person-answer.db.test.ts.
vi.mock("../../lib/payments/payouts/person-answer-gate", () => ({
  awaitsPersonsAnswer: async () => false,
  lockEarningsForSend: async () => undefined,
}));
/** The hold plan is proved on real rows (db/booking/payout-queue-head); here each claim's own gate decides. */
vi.mock("../../lib/payments/payouts/held-payouts", () => ({
  moneyHeldPayouts: async () => new Map(),
}));
vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open")>(
      "../fixtures/payout-locks-open",
    )
  ).payoutLocksOpen(),
);
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const reportSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: {
        user: { id: actorId, role: "ADMIN" },
        session: { createdAt: new Date() },
      },
    };
  }),
  requireOrgAccess: vi.fn(async function () {
    return {
      member: { id: "mem_owner", role: "OWNER" },
      session: {
        user: { id: "user_owner" },
        session: { createdAt: new Date() },
      },
      org: { slug: "acme" },
    };
  }),
}));
const mockLease = vi.hoisted(() => ({ controller: new AbortController() }));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  // The job has recorded the debit account configured now.
  readJobCheckpoint: vi.fn(async () => "debit-account:test"),
  withCronLock: (
    _job: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: mockLease.controller.signal }),
  LONG_JOB_TTL_MS: 1000,
}));
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
}));
vi.mock("../../lib/maintenance", () => ({
  getActiveOrgMaintenanceWindow: vi.fn(async () => null),
}));
vi.mock("../../lib/data/public-cache", () => ({
  purgeOrgSurfaces: vi.fn(),
}));
vi.mock("../../lib/compliance/tds", async () => ({
  ...(await vi.importActual<typeof import("../../lib/compliance/tds")>(
    "../../lib/compliance/tds",
  )),
  resolveEffectiveTdsRate: vi.fn(async () => 0.001),
}));
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  recoverClawbackOnPayout: vi.fn(async () => 0),
}));
vi.mock("../../lib/payments/payouts/balance-preflight", () => ({
  assertPayoutBalance: vi.fn(async function () {
    return { ok: true };
  }),
  reportPayoutBalance: vi.fn(),
}));
const createPayout = vi.hoisted(() =>
  vi.fn(async function () {
    return { id: "pout_1" };
  }),
);
let onProxyAgent: () => void = vi.hoisted(() => () => {});
const egressFetch = vi.hoisted(() => vi.fn());
vi.mock("undici", () => ({
  ProxyAgent: class {
    constructor() {
      onProxyAgent();
    }
  },
  fetch: (...a: unknown[]) => egressFetch(...a),
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/razorpay-payouts")
  >("../../lib/payments/payouts/razorpay-payouts")),
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  debitAccountFingerprint: () => "debit-account:test",
  getRazorpayPayoutsService: () => ({
    generateIdempotencyKey: (id: string) => `idem_${id}`,
    determinePayoutMode: () => "IMPS",
    createPayout,
  }),
}));
const findByReference = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/payouts/payout-gateway-lookup", () => ({
  findRazorpayPayoutByReference: (...a: unknown[]) => findByReference(...a),
  getRazorpayPayoutStatus: vi.fn(),
}));
const retryStagedOrgPayout = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/payouts", () => ({
  parkOrgPayoutForOperator: vi.fn(async () => "parked"),
  applyOrgGatewayStatus: vi.fn(),
  handlePayoutWebhook: vi.fn(),
  markOrgPayoutFailed: vi.fn(),
  retryStagedOrgPayout: (...a: unknown[]) => retryStagedOrgPayout(...a),
}));

const db = await vi.hoisted(async () => {
  const { OPEN_CONTROLS_ROW } =
    await import("../fixtures/payout-controls-open");
  return {
    platformPayoutConfig: { findUnique: async () => OPEN_CONTROLS_ROW },
    organizationPayout: {
      findFirst: vi.fn(async () => payout),
      findUnique: vi.fn(async (): Promise<Row | null> => payout),
      findUniqueOrThrow: vi.fn(async () => payout),
      // Nothing else paid: the 30-day sum is tested on real Postgres.
      aggregate: vi.fn(async () => ({ _sum: { amountPaise: null } })),
      findMany: vi.fn(async ({ where }: { where: Where }) =>
        [payout].filter((r) => matches(r, where)),
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Row }) => {
          if (!matches(payout, where)) return { count: 0 };
          for (const [k, v] of Object.entries(data)) {
            const inc = v as { increment?: number } | null;
            payout[k] =
              inc && typeof inc === "object" && "increment" in inc
                ? (payout[k] as number) + (inc.increment ?? 0)
                : v;
          }
          return { count: 1 };
        },
      ),
      update: vi.fn(async ({ data }: { data: Row }) =>
        Object.assign(payout, data),
      ),
      create: vi.fn(),
    },
    organizationPayoutAccount: { findUnique: vi.fn() },
    organizationEarnings: {
      findFirst: vi.fn(async () => null),
      // The batched earnings still owe exactly what the payout was minted for.
      aggregate: vi.fn(async function () {
        return {
          _sum: { orgSharePaise: payout.amountPaise, refundedAmountPaise: 0 },
        };
      }),
      findMany: vi.fn(),
      groupBy: vi.fn(),
      updateMany: vi.fn(async function (_a: { where: Where }) {
        return { count: 1 };
      }),
    },
    expertEarnings: {
      updateMany: vi.fn(async function (_a: { where: Where }) {
        return { count: 1 };
      }),
    },
    expertPayout: { findMany: vi.fn(async () => []) },
    platformIncident: { findMany: vi.fn(async () => []) },
    organization: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    chatChannelDirtyMark: { createMany: vi.fn() },
    orgAuditLog: {
      create: vi.fn(async function () {
        return {};
      }),
      findFirst: vi.fn(async () => null),
    },
    opsActionLog: {
      create: vi.fn(async function (_a: { data: Row }) {
        return { id: "ops" };
      }),
    },
    // user_maker created the batch from the organisation's side.
    orgMembership: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string } }) =>
        where.userId === "user_maker" ? { id: "membership_maker" } : null,
      ),
    },
    overageEvent: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    $transaction: vi.fn(
      async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(db),
    ),
    $disconnect: vi.fn(),
    $executeRaw: vi.fn(async () => 0),
  };
});
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { NextRequest } from "next/server";
import { PATCH as tenantPatch } from "../../app/api/organizations/[orgId]/payouts/[payoutId]/route";
import { POST as approve } from "../../app/api/admin/org-payouts/[id]/approve/route";
import { POST as hold } from "../../app/api/admin/org-payouts/[id]/hold/route";
import { POST as release } from "../../app/api/admin/org-payouts/[id]/release/route";
import { POST as verifyOrg } from "../../app/api/admin/organizations/[orgId]/verify/route";
import {
  createOrgPayoutBatches,
  processOrgPayout,
  processPendingOrgPayouts,
  retryStagedOrgPayout as retryStagedOrgPayoutForReal,
} from "../../lib/payments/payouts/org-payout-service";
import { handleStuckPayouts } from "../../scripts/payouts/handle-stuck-payouts";
import { RazorpayPayoutsService } from "../../lib/payments/payouts/razorpay-payouts";

const req = (body: unknown) =>
  new NextRequest("https://x.test/api", {
    method: "POST",
    body: JSON.stringify(body),
  });
const door = (
  route: (r: NextRequest, c: { params: Promise<unknown> }) => Promise<Response>,
  params: Record<string, string>,
  body: Row = { reason: "checked the bank proof" },
) => route(req(body), { params: Promise.resolve(params) });

beforeEach(() => {
  vi.clearAllMocks();
  actorId = "admin_1";
  process.env.ENABLE_LIVE_PAYOUTS = "true";
  payout = {
    id: "op_1",
    organizationId: "org_1",
    status: "PENDING",
    amountPaise: 6_000_000,
    netPayoutPaise: 6_000_000,
    currency: "INR",
    paymentGateway: "RAZORPAY",
    createdBy: "user_maker",
    orgApprovedBy: null,
    platformApprovalRequiredAt: null,
    platformHeldAt: null,
    createdAt: new Date(Date.now() - 86_400_000),
    updatedAt: new Date(),
    orgPayoutAccount: {
      status: "VERIFIED",
      razorpayFundAccountId: "fa_1",
      payoutsAllowedFromAt: null,
      payoutsFrozenAt: null,
    },
  };
  db.organizationPayoutAccount.findUnique.mockResolvedValue({
    payoutsAllowedFromAt: null,
  });
});

it("keeps an over-threshold payout PENDING after the org approves, and only a third person co-approves it", async () => {
  const res = await tenantPatch(
    new NextRequest("https://x.test/api", {
      method: "PATCH",
      body: JSON.stringify({ status: "APPROVED" }),
    }),
    { params: Promise.resolve({ orgId: "org_1", payoutId: "op_1" }) },
  );
  expect(res.status).toBe(200);
  expect(payout).toMatchObject({
    status: "PENDING",
    orgApprovedBy: "user_owner",
  });
  expect(payout.platformApprovalRequiredAt).toBeInstanceOf(Date);

  const typed = { reason: "checked the bank proof", confirm: "APPROVE" };
  for (const self of ["user_maker", "user_owner"]) {
    actorId = self;
    const refused = await door(approve, { id: "op_1" }, typed);
    expect(refused.status).toBe(403);
    expect(payout.status).toBe("PENDING");
  }
  actorId = "admin_1";
  // ₹60,000 is past the typed-confirm line: without the word nothing moves.
  const unconfirmed = await door(approve, { id: "op_1" });
  expect(unconfirmed.status).toBe(400);
  expect((await unconfirmed.json()).code).toBe("CONFIRM_WORD_REQUIRED");
  expect(payout.status).toBe("PENDING");
  expect((await door(approve, { id: "op_1" }, typed)).status).toBe(200);
  expect(payout).toMatchObject({ status: "APPROVED", approvedBy: "admin_1" });
  actorId = "admin_2";
  expect((await door(approve, { id: "op_1" }, typed)).status).toBe(409);
  expect(payout.approvedBy).toBe("admin_1");
});

it("a platform hold blocks processing and its release unblocks it", async () => {
  payout.status = "APPROVED";
  expect((await door(hold, { id: "op_1" })).status).toBe(200);
  expect(await processOrgPayout("op_1")).toMatchObject({ claimed: false });
  expect(createPayout).not.toHaveBeenCalled();

  expect((await door(release, { id: "op_1" })).status).toBe(200);
  expect(await processOrgPayout("op_1")).toMatchObject({
    claimed: true,
    submittedToGateway: true,
  });
  expect(createPayout).toHaveBeenCalledTimes(1);
});

it("a lease lost while the claim commits sends nothing and leaves the payout claimed for the stuck-payout job", async () => {
  payout.status = "APPROVED";
  const lease = new AbortController();
  const write = db.organizationPayout.updateMany.getMockImplementation();
  db.organizationPayout.updateMany.mockImplementationOnce(async (args) => {
    lease.abort();
    return write!(args);
  });

  await processPendingOrgPayouts({ signal: lease.signal });

  expect(createPayout).not.toHaveBeenCalled();
  expect(payout.status).toBe("PROCESSING");
  expect(payout.gatewayPayoutId ?? null).toBeNull();
});

/** A takeover found by the transport after its egress setup: it throws the lease's reason and sends nothing. */
const refuseAtTransport = (
  lease: AbortController,
  onRefuse: () => Promise<unknown> = async () => undefined,
) =>
  createPayout.mockImplementationOnce(async (...a: unknown[]) => {
    await onRefuse();
    lease.abort();
    (a[0] as { signal?: AbortSignal }).signal?.throwIfAborted();
    return { id: "pout_late" };
  });

it("a lease lost before the transport starts the first send sends nothing: the claimed payout stays unsent for the stuck-payout job", async () => {
  payout.status = "APPROVED";
  const lease = new AbortController();
  refuseAtTransport(lease);

  const run = await processPendingOrgPayouts({ signal: lease.signal });

  expect(createPayout).toHaveBeenCalledWith(
    expect.objectContaining({ signal: lease.signal }),
  );
  expect(run.errors).toEqual([]);
  expect(payout.status).toBe("PROCESSING");
  expect(payout.gatewayPayoutId ?? null).toBeNull();
});

describe("a staged org payout's retry refused at the transport", () => {
  beforeEach(() => {
    Object.assign(payout, {
      status: "PROCESSING",
      gatewayPayoutId: null,
      retryCount: 1,
      tdsDeductedAt: new Date(Date.now() - 3_600_000),
      debitAccountHash: "debit-account:test",
      sentFundAccountId: "fa_1",
      needsReconciliationAt: null,
      organization: { name: "Acme" },
    });
    (payout.orgPayoutAccount as Row).updatedAt = new Date(0);
  });

  it("keeps its attempt: at the last attempt the payout is sent next time, not parked", async () => {
    const lease = new AbortController();
    refuseAtTransport(lease);

    const refused = await retryStagedOrgPayoutForReal("op_1", {
      signal: lease.signal,
    });

    expect(refused).toEqual({ kind: "moved" });
    expect(payout).toMatchObject({ gatewayPayoutId: null, retryCount: 1 });
    expect(await retryStagedOrgPayoutForReal("op_1")).toMatchObject({
      kind: "sent",
    });
    expect(payout).toMatchObject({
      gatewayPayoutId: "pout_1",
      retryCount: 2,
      needsReconciliationAt: null,
    });
  });

  it("a retry that read the count before this one took its attempt is still fenced", async () => {
    const lease = new AbortController();
    let fenced: unknown;
    refuseAtTransport(lease, async () => {
      // A second retry read the row before this one took its attempt.
      db.organizationPayout.findUnique.mockImplementationOnce(
        async function () {
          return {
            ...payout,
            retryCount: 1,
          };
        },
      );
      fenced = await retryStagedOrgPayoutForReal("op_1");
    });

    await retryStagedOrgPayoutForReal("op_1", { signal: lease.signal });

    expect(fenced).toEqual({ kind: "moved" });
    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(payout).toMatchObject({ gatewayPayoutId: null, retryCount: 1 });
  });
});

it("a lease lost while the re-drive reads its batch looks up nothing", async () => {
  Object.assign(payout, {
    status: "PROCESSING",
    gatewayPayoutId: "pout_9",
    updatedAt: new Date(0),
  });
  const lease = new AbortController();
  const read = db.organizationPayout.findMany.getMockImplementation();
  // The stale batch read is the re-drive's; the takeover lands while it runs.
  db.organizationPayout.findMany.mockImplementation(async (args) => {
    if (!("updatedAt" in args.where)) return read!(args);
    lease.abort();
    return [payout];
  });
  const { getRazorpayPayoutStatus } =
    (await import("../../lib/payments/payouts/payout-gateway-lookup")) as unknown as {
      getRazorpayPayoutStatus: Mock;
    };

  await processPendingOrgPayouts({ signal: lease.signal });

  db.organizationPayout.findMany.mockImplementation(read!);
  expect(getRazorpayPayoutStatus).not.toHaveBeenCalled();
  expect(findByReference).not.toHaveBeenCalled();
});

it("verifying sponsor X releases only earnings whose payment X sponsored", async () => {
  db.organization.findUnique.mockResolvedValue({
    id: "org_X",
    status: "PENDING_VERIFICATION",
  });
  db.organization.findUniqueOrThrow.mockResolvedValue({
    id: "org_X",
    slug: "x",
  });
  const res = await door(
    verifyOrg,
    { orgId: "org_X" },
    {
      action: "VERIFY",
      reason: "documents reviewed",
    },
  );
  expect(res.status).toBe(200);

  const calls = [
    ...db.organizationEarnings.updateMany.mock.calls,
    ...db.expertEarnings.updateMany.mock.calls,
  ].map(([arg]) => arg as { where: Where & { payment: Where } });
  expect(calls).toHaveLength(6);
  for (const { where } of calls) {
    expect(where).not.toHaveProperty("organizationId");
    expect(where.payment.organizationId).toBe("org_X");
  }
  expect(db.organizationEarnings.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ holdUntilAt: expect.any(Object) }),
      data: { status: "READY" },
    }),
  );
  expect(db.opsActionLog.create.mock.calls[0][0]).toMatchObject({
    data: { action: "organization.verify", targetId: "org_X" },
  });
});

it("counts an org's batch failure once and still batches the next org", async () => {
  db.organizationEarnings.groupBy.mockResolvedValue([
    { organizationId: "org_a", _count: 1, _min: { createdAt: new Date(0) } },
    { organizationId: "org_b", _count: 1, _min: { createdAt: new Date(0) } },
  ]);
  db.organizationPayoutAccount.findUnique.mockImplementation(
    async ({ where }: { where: { organizationId: string } }) => {
      if (where.organizationId === "org_a") throw new Error("db hiccup");
      return { id: "acc_b", status: "VERIFIED" };
    },
  );
  db.organizationPayout.findUnique.mockResolvedValue(null);
  db.organizationPayout.create.mockImplementation(async function ({
    data,
  }: {
    data: Row;
  }) {
    return {
      id: "op_b",
      ...data,
    };
  });
  db.organizationEarnings.findMany.mockResolvedValue([
    {
      id: "oe_b",
      grossAmountPaise: 100_000,
      platformFeePaise: 10_000,
      orgSharePaise: 90_000,
      refundedAmountPaise: 0,
      currency: "INR",
    },
  ]);
  db.organization.findUnique.mockResolvedValue(null);

  const run = await createOrgPayoutBatches({
    periodEnd: new Date(),
    limit: 10,
  });
  expect(run).toMatchObject({ failed: 1, payoutsCreated: 1 });
  expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  expect(reportSentryMessage.mock.calls[0][0]).toBe(
    "org-payout-batch-failures",
  );
});

it("retries a stuck org payout in place only when the gateway confirms it holds none", async () => {
  payout = {
    id: "op_s",
    status: "PROCESSING",
    gatewayPayoutId: null,
    retryCount: 0,
    // Its first send recorded the debit account configured now.
    debitAccountHash: "debit-account:test",
    updatedAt: new Date(0),
  };
  retryStagedOrgPayout.mockResolvedValue({
    kind: "sent",
    providerPayoutId: "pout_retry",
  });
  findByReference.mockResolvedValueOnce({
    kind: "gateway_error",
    detail: "503",
  });
  const first = await handleStuckPayouts();
  expect(payout.status).toBe("PROCESSING");
  expect(first.errors).toHaveLength(1);
  expect(retryStagedOrgPayout).not.toHaveBeenCalled();

  findByReference.mockResolvedValueOnce({ kind: "none" });
  const second = await handleStuckPayouts();
  expect(retryStagedOrgPayout).toHaveBeenCalledWith("op_s", expect.anything());
  expect(payout.status).toBe("PROCESSING");
  expect(second.retriedCount).toBe(1);
});

it("a stuck org payout whose lease is lost during the reference lookup is not retried, and stays as it was", async () => {
  payout = {
    id: "op_s",
    status: "PROCESSING",
    gatewayPayoutId: null,
    retryCount: 0,
    debitAccountHash: "debit-account:test",
    updatedAt: new Date(0),
  };
  const before = { ...payout };
  mockLease.controller = new AbortController();
  findByReference.mockImplementationOnce(async () => {
    mockLease.controller.abort();
    return { kind: "none" };
  });

  await handleStuckPayouts();
  mockLease.controller = new AbortController();

  expect(retryStagedOrgPayout).not.toHaveBeenCalled();
  expect(createPayout).not.toHaveBeenCalled();
  expect(payout).toEqual(before);
});

it("the RazorpayX transport checks the run's lease after its egress setup: a takeover found while it loads sends nothing", async () => {
  process.env.RAZORPAYX_EGRESS_PROXY_URL = "http://proxy.test:3128";
  const lease = new AbortController();
  onProxyAgent = () => lease.abort();
  let stopped: unknown;
  try {
    await new RazorpayPayoutsService({
      keyId: "rzp_live_x",
      keySecret: "s",
      accountNumber: "acc",
    })
      .createPayout({
        fundAccountId: "fa_1",
        amount: 10_000,
        currency: "INR",
        mode: "IMPS",
        purpose: "payout",
        idempotencyKey: "idem_op_1",
        signal: lease.signal,
      })
      .catch((error: unknown) => (stopped = error));
  } finally {
    onProxyAgent = () => {};
    delete process.env.RAZORPAYX_EGRESS_PROXY_URL;
  }
  expect(lease.signal.aborted).toBe(true);
  expect(stopped).toBe(lease.signal.reason);
  expect(egressFetch).not.toHaveBeenCalled();
});
