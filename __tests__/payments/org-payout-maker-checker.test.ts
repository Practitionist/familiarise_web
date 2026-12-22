/**
 * @jest-environment node
 */

/**
 * The organisation rail keeps its platform co-approval apart from the
 * organisation's side (its approver, or a member who created the batch); the
 * admin who started a batch by hand co-approves it. Disbursement sends every
 * pending payout, whoever approved it, and never counts the administrators.
 */
const WINDOW = new Date("2026-11-02T20:00:00.000Z");
const OLD = new Date(WINDOW.getTime() - 3 * 24 * 60 * 60 * 1000);
const earning = {
  id: "oe-1",
  organizationId: "org-a",
  createdAt: OLD,
  grossAmountPaise: 100_000,
  platformFeePaise: 10_000,
  orgSharePaise: 90_000,
  refundedAmountPaise: 0,
  currency: "INR",
};
let pending: Record<string, unknown>[] = [];
let stale: Record<string, unknown>[] = [];
let approvalRow: Record<string, unknown> | null = null;
/** Users with an OrgMembership row in the payout's organisation. */
let mockMembers: string[] = [];
const recordEvent = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock("../../lib/payments/payouts/payout-controls", () =>
  jest.requireActual("../fixtures/payout-locks-open").payoutLocksOpen(),
);
jest.mock("../../lib/prisma", () => {
  const client = {
    platformPayoutConfig: {
      findUnique: async () =>
        jest.requireActual("../fixtures/payout-controls-open")
          .OPEN_CONTROLS_ROW,
    },
    organizationEarnings: {
      groupBy: jest.fn(async () => [
        {
          organizationId: earning.organizationId,
          _count: 1,
          _min: { createdAt: earning.createdAt },
        },
      ]),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => [earning]),
    },
    organizationPayoutAccount: {
      findUnique: jest.fn(async () => ({ status: "VERIFIED" })),
    },
    organizationPayout: {
      findUnique: jest.fn(async ({ where }: { where: { id?: string } }) =>
        where.id ? (approvalRow ?? { status: "APPROVED" }) : null,
      ),
      findMany: jest
        .fn()
        .mockImplementation(
          async ({ where }: { where: { status: unknown } }) =>
            where.status === "PROCESSING" ? stale : pending,
        ),
      create: jest.fn(async ({ data }: { data: object }) => ({
        id: "op-1",
        ...data,
      })),
      update: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    organization: { findUnique: jest.fn(async () => null) },
    orgMembership: {
      findFirst: jest.fn(async ({ where }: { where: { userId: string } }) =>
        mockMembers.includes(where.userId) ? { id: "membership" } : null,
      ),
    },
    orgAuditLog: { create: jest.fn(async () => ({})) },
    $transaction: jest.fn(
      async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(client),
    ),
  };
  return { __esModule: true, default: client };
});
jest.mock("../../lib/enterprise/system-events", () => ({
  ...jest.requireActual("../../lib/enterprise/system-events"),
  recordSystemEventSafe: (...args: unknown[]) => recordEvent(...args),
}));
jest.mock("../../lib/payments/payouts/payout-gateway-lookup", () => ({
  findRazorpayPayoutByReference: jest.fn(async () => ({ kind: "none" })),
}));
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  ...jest.requireActual("../../lib/payments/payouts/razorpay-payouts"),
  getRazorpayPayoutsService: jest.fn(() => ({})),
  debitAccountFingerprint: () => "debit-account:test",
}));
jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn(async () => "tok"),
  releaseLock: jest.fn(async () => undefined),
}));
jest.mock("../../lib/maintenance", () => ({
  getActiveOrgMaintenanceWindow: jest.fn(async () => null),
}));
jest.mock("../../lib/compliance/tds", () => ({
  ...jest.requireActual("../../lib/compliance/tds"),
  resolveEffectiveTdsRate: jest.fn(async () => 0.001),
}));
jest.mock("../../lib/payments/payouts/clawback-recovery", () => ({
  ...jest.requireActual("../../lib/payments/payouts/clawback-recovery"),
  recoverClawbackOnPayout: jest.fn(async () => 0),
}));

import prisma from "@/lib/prisma";
import {
  approveOrgPayout,
  createOrgPayoutBatches,
  processPendingOrgPayouts,
} from "@/lib/payments/payouts/org-payout-service";
import { PayoutMakerCheckerError } from "@/lib/payments/payouts/shared-lifecycle";

const payouts = jest.mocked(prisma.organizationPayout);

beforeEach(() => {
  jest.clearAllMocks();
  pending = [];
  stale = [];
  approvalRow = null;
  mockMembers = ["member_1", "member_2"];
});

it("lets a sole admin who started the batch by hand co-approve its payout above ₹50,000; cron mints as SYSTEM_CRON", async () => {
  await createOrgPayoutBatches({
    periodEnd: WINDOW,
    limit: 10,
    createdBy: "admin_1",
  });
  const manual = payouts.create.mock.calls[0][0].data;
  expect(manual.createdBy).toBe("admin_1");

  approvalRow = {
    status: "PENDING",
    createdBy: "admin_1",
    orgApprovedBy: "member_1",
    organizationId: "org-a",
    amountPaise: 6_000_000,
    platformApprovalRequiredAt: new Date(),
  };
  await expect(approveOrgPayout("op-1", "admin_1")).resolves.toEqual({
    organizationId: "org-a",
    amountPaise: 6_000_000,
  });
  approvalRow = null;

  await createOrgPayoutBatches({ periodEnd: WINDOW, limit: 10 });
  expect(payouts.create.mock.calls[1][0].data.createdBy).toBe("SYSTEM_CRON");
});

it.each([
  ["the organisation's own approver", "admin_2", "member_1"],
  [
    "a member of the organisation who created the batch",
    "member_2",
    "member_2",
  ],
])(
  "never lets %s co-approve at the platform",
  async (_label, createdBy, platformUserId) => {
    approvalRow = {
      status: "PENDING",
      createdBy,
      orgApprovedBy: "member_1",
      organizationId: "org-a",
      amountPaise: 6_000_000,
      platformApprovalRequiredAt: new Date(),
    };
    const refusal = approveOrgPayout("op-1", platformUserId);
    await expect(refusal).rejects.toBeInstanceOf(PayoutMakerCheckerError);
    // The back office shows this message as it stands.
    await expect(refusal).rejects.toThrow(
      "You approved this payout for the organisation, or created it as one of its members, so you cannot also approve it for Familiarise.",
    );
    expect(payouts.updateMany).not.toHaveBeenCalled();
  },
);

it("disburses every pending payout, whoever approved it, and records no maker-checker event", async () => {
  pending = [
    { id: "op-platform", approvedBy: "admin_1", orgApprovedBy: "member_1" },
    { id: "op-org", approvedBy: "admin_2", orgApprovedBy: "admin_1" },
    { id: "op-other", approvedBy: "admin_2", orgApprovedBy: "member_1" },
  ];
  await processPendingOrgPayouts({ limit: 10 });
  expect(payouts.findUnique.mock.calls.map(([args]) => args.where.id)).toEqual([
    "op-platform",
    "op-org",
    "op-other",
  ]);
  expect(recordEvent).not.toHaveBeenCalled();
});

// The stuck-payout job retries it in place, under the key its first send used.
it("leaves a stale payout the gateway never saw PROCESSING and unsent", async () => {
  const OLD_UPDATE = new Date(Date.now() - 2 * 60 * 60 * 1000);
  stale = [
    {
      id: "op-mine",
      gatewayPayoutId: null,
      debitAccountHash: "debit-account:test",
      approvedBy: "admin_1",
      orgApprovedBy: "member_1",
      updatedAt: OLD_UPDATE,
    },
    {
      id: "op-theirs",
      gatewayPayoutId: null,
      debitAccountHash: "debit-account:test",
      approvedBy: "admin_2",
      orgApprovedBy: "member_1",
      updatedAt: OLD_UPDATE,
    },
  ];
  const run = await processPendingOrgPayouts({ limit: 10 });

  expect(payouts.updateMany).not.toHaveBeenCalled();
  expect(payouts.findUnique).not.toHaveBeenCalled();
  expect(recordEvent).not.toHaveBeenCalled();
  expect(run.errors).toEqual([]);
});
