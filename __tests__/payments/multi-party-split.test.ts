/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/feature-flags", () => ({
  ENABLE_HOST_ORGS: true,
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(),
}));
vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  hasUnappliedReceipt: vi.fn(async () => false),
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock("../../lib/stream-client", () => ({
  getStreamChatClient: vi.fn(),
  getStreamVideoClient: vi.fn(),
  isExpectedStreamError: () => false,
}));
vi.mock("../../lib/stream/event-channel-service", () => ({
  removeUserFromEventChannel: vi.fn(),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyCollaboratorInvited: vi.fn(),
  notifyCollaboratorAccepted: vi.fn(),
  notifyCollaboratorDeclined: vi.fn(),
  notifyCollaboratorRemoved: vi.fn(),
  notifyCollaboratorWithdrawn: vi.fn(),
}));
vi.mock("../../lib/email/senders/collaborators", () => ({
  sendCollaboratorInvitedEmail: vi.fn(),
  sendCollaboratorAcceptedEmail: vi.fn(),
  sendCollaboratorDeclinedEmail: vi.fn(),
  sendCollaboratorRemovedEmail: vi.fn(),
  sendCollaboratorWithdrawnEmail: vi.fn(),
}));
vi.mock("../../utils/organization-roles", () => ({
  hasOrgPermission: vi.fn(() => false),
}));

const mockPostLedgerTxn = vi.hoisted(() =>
  vi.fn(async function (_tx: unknown, _input: unknown) {
    return {
      id: "journal-1",
    };
  }),
);
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (txArg: unknown, input: unknown) =>
    mockPostLedgerTxn(txArg, input),
}));

const mockSettleB2cPlatformFeePaise = vi.hoisted(() => vi.fn());
const mockPlanB2cPlatformFeePaise = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/pricing/platform-fee", () => ({
  settleB2cPlatformFeePaise: (...args: unknown[]) =>
    mockSettleB2cPlatformFeePaise(...args),
  planB2cPlatformFeePaise: (...args: unknown[]) =>
    mockPlanB2cPlatformFeePaise(...args),
}));

vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  computeHoldUntil: vi.fn(() => new Date("2026-10-15T00:00:00Z")),
  holdHoursFor: vi.fn(() => 24),
  withNewExpertHold: vi.fn(
    async (_db: unknown, _id: unknown, at: unknown) => at,
  ),
  lastLiveOccurrenceEnd: vi.fn(async () => new Date("2026-10-14T00:00:00Z")),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));

import { createEarningsFromPayment } from "@/lib/payments/payouts/earnings-service";
import type { Posting } from "@/lib/payments/ledger/post";

interface MockEarningRow {
  id: string;
  expertProfileId: string;
  grossAmountPaise: number;
  platformFeePaise: number;
  expertSharePaise: number;
  role: string;
  shareBps: number;
}

interface MockOrgEarningRow {
  id: string;
  organizationId: string;
  expertProfileId: string | null;
  role: string;
  grossAmountPaise: number;
  platformFeePaise: number;
  orgSharePaise: number;
  expertSharePaise: number;
}

function assertJournalBalanced(postings: Posting[]) {
  const debits = postings
    .filter((p) => p.direction === "DEBIT")
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const credits = postings
    .filter((p) => p.direction === "CREDIT")
    .reduce((sum, p) => sum + p.amountPaise, 0);
  expect(debits).toBeGreaterThan(0);
  expect(credits).toBe(debits);
  return { debits, credits };
}

function useFlatB2cFeeBps(bps: number) {
  const compute = async (
    _tx: unknown,
    _p: unknown,
    _cp: unknown,
    slice: number,
  ) => Math.floor((slice * bps) / 10_000);
  mockSettleB2cPlatformFeePaise.mockImplementation(compute);
  mockPlanB2cPlatformFeePaise.mockImplementation(compute);
}

/** Routes the suite's fee double to the real fee module. */
async function useRealFeeModule() {
  const real = await vi.importActual<
    typeof import("../../lib/payments/pricing/platform-fee")
  >("../../lib/payments/pricing/platform-fee");
  mockSettleB2cPlatformFeePaise.mockImplementation(
    real.settleB2cPlatformFeePaise,
  );
  mockPlanB2cPlatformFeePaise.mockImplementation(real.planB2cPlatformFeePaise);
}

function makeCollaboratorRow(opts: {
  id: string;
  expertProfileId: string;
  revenueShareBps: number;
  role?: string;
  userId?: string;
  name?: string;
}) {
  return {
    id: opts.id,
    expertProfileId: opts.expertProfileId,
    status: "ACCEPTED",
    role: opts.role ?? "CO_HOST",
    revenueShareBps: opts.revenueShareBps,
    expertProfile: {
      userId: opts.userId ?? `u-${opts.expertProfileId}`,
      user: { name: opts.name ?? "Collaborator" },
    },
  };
}

function makeRateCard(id: string, platformBps: number, orgBps: number) {
  return {
    id,
    platformBps,
    orgBps,
    expertBps: 10_000 - platformBps - orgBps,
  };
}

interface EarningsHarnessOptions {
  collaborators?: ReturnType<typeof makeCollaboratorRow>[];
  webinarOwner?: {
    expertProfileId: string | null;
    organizationId: string | null;
  };
  classOwner?: {
    expertProfileId: string | null;
    organizationId: string | null;
  };
  membershipResolver?: (where: {
    expertProfileId?: string;
    organizationId?: string;
  }) => unknown;
  rateCardResolver?: (where: {
    id?: string;
    organizationId?: string;
  }) => unknown;
  paymentLegs?: Array<{ source: string; amountPaise: number }>;
  billingAccount?: { ownerOrgId: string; fundingSource: string } | null;
  organization?: { id?: string; status: string; canHost?: boolean } | null;
}

function createEarningsTestHarness(options: EarningsHarnessOptions = {}) {
  const createdExpertRows: MockEarningRow[] = [];
  const createdOrgRows: MockOrgEarningRow[] = [];

  const tx = {
    expertEarnings: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Omit<MockEarningRow, "id"> }) => {
        const row = { id: `ce-${createdExpertRows.length + 1}`, ...data };
        createdExpertRows.push(row);
        return row;
      }),
    },
    supportCase: { findMany: vi.fn(async () => []) },
    // No payment of a member's stands beside it.
    payment: { findMany: vi.fn(async () => []) },
    organizationEarnings: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(
        async ({ data }: { data: Omit<MockOrgEarningRow, "id"> }) => {
          const row = { id: `oe-${createdOrgRows.length + 1}`, ...data };
          createdOrgRows.push(row);
          return row;
        },
      ),
    },
    collaborator: {
      findMany: vi.fn(async () => options.collaborators ?? []),
    },
    // A seat with no stored sessions keeps one row per payee.
    appointmentParticipant: { findFirst: vi.fn(async () => null) },
    ...(options.webinarOwner
      ? {
          webinarPlan: {
            findUnique: vi.fn(async () => options.webinarOwner),
          },
        }
      : {}),
    ...(options.classOwner
      ? { classPlan: { findUnique: vi.fn(async () => options.classOwner) } }
      : {}),
    bookingUtilization: { findUnique: vi.fn(async () => null) },
    orgMembership: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { expertProfileId?: string; organizationId?: string };
        }) =>
          options.membershipResolver ? options.membershipResolver(where) : null,
      ),
    },
    rateCard: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { id?: string; organizationId?: string };
        }) =>
          options.rateCardResolver ? options.rateCardResolver(where) : null,
      ),
    },
    contract: { findFirst: vi.fn(async () => null) },
    paymentLeg: {
      findMany: vi.fn(async () => options.paymentLegs ?? []),
      findUnique: vi.fn(async () => null),
    },
    overageEvent: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    ...(options.billingAccount
      ? {
          billingAccount: {
            findUnique: vi.fn(async () => options.billingAccount),
          },
        }
      : {}),
    ...(options.organization
      ? {
          organization: {
            findUnique: vi.fn(async () => options.organization),
          },
        }
      : {}),
  };

  return { tx: tx as never, createdExpertRows, createdOrgRows };
}

function makeSplitPayment(opts: {
  id: string;
  amount: number;
  appointmentId: string;
  expertProfileId: string | null;
  organizationId?: string | null;
  webinarPlanId?: string;
  classPlanId?: string;
  paymentOrgId?: string;
  billingAccountId?: string;
  /** The rate checkout stamps on every order, sponsored ones included. */
  platformFeeBps?: number;
}) {
  return {
    id: opts.id,
    userId: "u-buyer",
    ...(opts.platformFeeBps !== undefined
      ? {
          platformFeeBps: opts.platformFeeBps,
          attributionSource: "MARKETPLACE",
        }
      : {}),
    ...(opts.paymentOrgId ? { organizationId: opts.paymentOrgId } : {}),
    ...(opts.billingAccountId
      ? { billingAccountId: opts.billingAccountId }
      : {}),
    amountPaise: opts.amount,
    originalAmountPaise: opts.amount,
    taxAmountPaise: 0,
    currency: "INR",
    createdAt: new Date("2026-10-09T10:00:00Z"),
    appointmentId: opts.appointmentId,
    appointment: {
      expertProfile: opts.expertProfileId ? { id: opts.expertProfileId } : null,
      organizationId: opts.organizationId ?? null,
      ...(opts.webinarPlanId
        ? { webinar: { webinarPlanId: opts.webinarPlanId } }
        : {}),
      ...(opts.classPlanId ? { class: { classPlanId: opts.classPlanId } } : {}),
    },
  } as never;
}

function expectBalancedJournalWithDebits(expectedDebits: number) {
  const journalArg = mockPostLedgerTxn.mock.calls[0][1] as {
    postings: Posting[];
  };
  const { debits } = assertJournalBalanced(journalArg.postings);
  expect(debits).toBe(expectedDebits);
}

describe("multi-party collaborator revenue splitting & settlement invariants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("1. Solo host + solo collaborators: splits pre-fee grossSlice, deducts single 20% fee per party, and assigns residual paise & bps to OWNER", async () => {
    useFlatB2cFeeBps(2000);

    const { tx, createdExpertRows, createdOrgRows } = createEarningsTestHarness(
      {
        collaborators: [
          makeCollaboratorRow({
            id: "collab-1",
            expertProfileId: "cp-collab",
            revenueShareBps: 3333,
            name: "Collab",
          }),
        ],
        webinarOwner: { expertProfileId: "cp-host", organizationId: null },
      },
    );

    const ownerEarningId = await createEarningsFromPayment({
      payment: makeSplitPayment({
        id: "pay-solo-odd",
        amount: 10_003,
        appointmentId: "appt-1",
        expertProfileId: "cp-host",
        webinarPlanId: "wp-solo",
      }),
      appointmentType: "WEBINAR",
      teamAt: new Date("2026-10-09T10:00:00Z"),
      tx,
    });

    expect(ownerEarningId).toBe("ce-1");
    expect(createdOrgRows).toHaveLength(0);
    expect(createdExpertRows).toHaveLength(2);

    const ownerRow = createdExpertRows.find((r) => r.role === "OWNER")!;
    const collabRow = createdExpertRows.find((r) => r.role === "COLLABORATOR")!;

    // Pre-fee gross slices sum to exact payment grossAmountPaise (10_003)
    expect(collabRow.grossAmountPaise).toBe(3333);
    expect(ownerRow.grossAmountPaise).toBe(6670);
    expect(ownerRow.grossAmountPaise + collabRow.grossAmountPaise).toBe(10_003);

    // Share bps sum to exact 10_000 with residual assigned to OWNER
    expect(ownerRow.shareBps + collabRow.shareBps).toBe(10_000);

    // Single 20% fee applied per slice (never double-deducted)
    expect(ownerRow.platformFeePaise).toBe(1334);
    expect(ownerRow.expertSharePaise).toBe(5336);
    expect(collabRow.platformFeePaise).toBe(666);
    expect(collabRow.expertSharePaise).toBe(2667);

    // The new-expert hold is judged per payee, not from the owner alone.
    const { withNewExpertHold } =
      await import("../../lib/payments/payouts/earnings-hold");
    const payees = (withNewExpertHold as Mock).mock.calls.map(([, cp]) => cp);
    expect(payees).toEqual(expect.arrayContaining(["cp-host", "cp-collab"]));

    expectBalancedJournalWithDebits(10_003);
  });

  it("2. Org-hosted webinar with org-affiliated collaborator: applies single fee per party slice (never double fee) and balances double-entry journal", async () => {
    const memberships: Record<string, { orgId: string; rateCardId: string }> = {
      "cp-host-org": { orgId: "org-host", rateCardId: "rc-host" },
      "cp-collab-org": { orgId: "org-collab", rateCardId: "rc-collab" },
    };

    const { tx, createdExpertRows, createdOrgRows } = createEarningsTestHarness(
      {
        collaborators: [
          makeCollaboratorRow({
            id: "collab-org",
            expertProfileId: "cp-collab-org",
            revenueShareBps: 3000,
            name: "Org Collab",
          }),
        ],
        webinarOwner: {
          expertProfileId: "cp-host-org",
          organizationId: "org-host",
        },
        membershipResolver: (where) => {
          const hit = where.expertProfileId
            ? memberships[where.expertProfileId]
            : undefined;
          return hit
            ? {
                organizationId: hit.orgId,
                payoutRecipient: "SELF",
                rateCardOverrideId: hit.rateCardId,
                organization: { id: hit.orgId },
              }
            : null;
        },
        rateCardResolver: (where) =>
          where.id === "rc-host" || where.organizationId === "org-host"
            ? makeRateCard("rc-host", 1500, 1000)
            : makeRateCard("rc-collab", 1200, 800),
      },
    );

    await createEarningsFromPayment({
      payment: makeSplitPayment({
        id: "pay-org-multi",
        amount: 100_000,
        appointmentId: "appt-org-1",
        expertProfileId: "cp-host-org",
        organizationId: "org-host",
        webinarPlanId: "wp-org-1",
      }),
      appointmentType: "WEBINAR",
      teamAt: new Date("2026-10-09T10:00:00Z"),
      tx,
    });

    const ownerRow = createdExpertRows.find((r) => r.role === "OWNER")!;
    const collabRow = createdExpertRows.find((r) => r.role === "COLLABORATOR")!;
    expect(ownerRow).toMatchObject({
      grossAmountPaise: 70_000,
      platformFeePaise: 10_500,
      expertSharePaise: 52_500,
    });
    expect(collabRow).toMatchObject({
      grossAmountPaise: 30_000,
      platformFeePaise: 3_600,
      expertSharePaise: 24_000,
    });

    expect(createdOrgRows).toHaveLength(2);
    expect(
      createdOrgRows.map((o) => o.orgSharePaise).reduce((a, b) => a + b, 0),
    ).toBe(9_400);

    expectBalancedJournalWithDebits(100_000);
  });

  it("3. Ownerless org catalog plan (expertProfileId: null, organizationId: org_1) with accepted collaborator: settles owner share into OrganizationEarnings + ORG_PAYABLE", async () => {
    useFlatB2cFeeBps(2000);

    const { tx, createdExpertRows, createdOrgRows } = createEarningsTestHarness(
      {
        collaborators: [
          makeCollaboratorRow({
            id: "collab-guest",
            expertProfileId: "cp-guest",
            revenueShareBps: 3000,
            name: "Guest",
          }),
        ],
        webinarOwner: { expertProfileId: null, organizationId: "org_1" },
        organization: { id: "org_1", status: "ACTIVE", canHost: true },
        rateCardResolver: () => makeRateCard("rc-org-default", 1000, 9000),
      },
    );

    const ownerId = await createEarningsFromPayment({
      payment: makeSplitPayment({
        id: "pay-ownerless-org",
        amount: 100_000,
        appointmentId: "appt-ownerless",
        expertProfileId: null,
        organizationId: "org_1",
        webinarPlanId: "wp-ownerless",
      }),
      appointmentType: "WEBINAR",
      teamAt: new Date("2026-10-09T10:00:00Z"),
      tx,
    });

    expect(ownerId).toBeNull();
    expect(createdExpertRows).toHaveLength(1);
    expect(createdExpertRows[0]).toMatchObject({
      expertProfileId: "cp-guest",
      role: "COLLABORATOR",
      grossAmountPaise: 30_000,
      platformFeePaise: 6_000,
      expertSharePaise: 24_000,
    });

    expect(createdOrgRows).toHaveLength(1);
    expect(createdOrgRows[0]).toMatchObject({
      organizationId: "org_1",
      expertProfileId: null,
      role: "OWNER",
      grossAmountPaise: 70_000,
      platformFeePaise: 7_000,
      orgSharePaise: 63_000,
      expertSharePaise: 0,
    });

    expectBalancedJournalWithDebits(100_000);
  });

  it("4. Sponsored seat: an organisation pays for a ₹10,000 class seat and each party still pays the stamped 20% fee on their own slice", async () => {
    await useRealFeeModule();

    const { tx, createdExpertRows } = createEarningsTestHarness({
      collaborators: [
        makeCollaboratorRow({
          id: "collab-b2b",
          expertProfileId: "cp-collab-b2b",
          revenueShareBps: 2000,
          role: "CO_INSTRUCTOR",
          name: "B2B Collab",
        }),
      ],
      classOwner: { expertProfileId: "cp-host-b2b", organizationId: null },
      paymentLegs: [{ source: "WALLET", amountPaise: 1_000_000 }],
      billingAccount: { ownerOrgId: "org-sponsor", fundingSource: "WALLET" },
      organization: { status: "ACTIVE" },
    });

    await createEarningsFromPayment({
      payment: makeSplitPayment({
        id: "pay-b2b",
        amount: 1_000_000,
        appointmentId: "appt-b2b",
        expertProfileId: "cp-host-b2b",
        classPlanId: "cp-plan-b2b",
        paymentOrgId: "org-sponsor",
        billingAccountId: "ba-sponsor",
        platformFeeBps: 2000,
      }),
      appointmentType: "CLASS",
      teamAt: new Date("2026-10-09T10:00:00Z"),
      tx,
    });

    expect(createdExpertRows).toHaveLength(2);
    expect(createdExpertRows[0]).toMatchObject({
      expertProfileId: "cp-host-b2b",
      role: "OWNER",
      grossAmountPaise: 800_000,
      platformFeePaise: 160_000,
      expertSharePaise: 640_000,
    });
    expect(createdExpertRows[1]).toMatchObject({
      expertProfileId: "cp-collab-b2b",
      role: "COLLABORATOR",
      grossAmountPaise: 200_000,
      platformFeePaise: 40_000,
      expertSharePaise: 160_000,
    });

    expectBalancedJournalWithDebits(1_000_000);
  });
});
