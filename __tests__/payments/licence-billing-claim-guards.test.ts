/**
 * @vitest-environment node
 */

/**
 * The licence renewal job prices an invoice from terms it read before its
 * transaction, so the claim repeats those terms; and a renewal reminder, read
 * and claimed, goes only to a contract the job still bills.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";

vi.mock("@/lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    _name: string,
    _opts: unknown,
    fn: (ctx: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
}));
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEventSafe: vi.fn(),
}));
const notifyRenewal = vi.hoisted(() => vi.fn());
vi.mock("@/lib/novu/org-workflows", () => ({
  notifyOrgLicenseRenewalUpcoming: (...a: unknown[]) => notifyRenewal(...a),
}));
vi.mock("@/lib/email/senders/money", () => ({
  sendOrgOperationalEmail: vi.fn(),
}));

const findMany = vi.hoisted(() => vi.fn());
const reminderClaim = vi.hoisted(() => vi.fn());
const invoiceClaim = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    billingSubscription: {
      fields: {},
      findMany: (...a: unknown[]) => findMany(...a),
      updateMany: (...a: unknown[]) => reminderClaim(...a),
    },
    // Someone is on the licence, and no day of it is on an invoice yet.
    programAssignment: {
      findMany: async () => [
        {
          orgMembershipId: "m-1",
          programId: "p-1",
          status: "ACTIVE",
          periodStart: new Date("2027-01-01T00:00:00Z"),
          periodEnd: new Date("2027-02-01T00:00:00Z"),
          createdAt: new Date("2027-01-01T00:00:00Z"),
          rolledToAssignment: null,
          rolledFromAssignment: null,
          program: {
            archivedAt: null,
            licensedSeatConfig: { cycle: "MONTHLY" },
          },
        },
      ],
    },
    organizationInvoice: { findMany: async () => [] },
    $transaction: (
      fn: (t: { billingSubscription: { updateMany: Mock } }) => unknown,
    ) => fn({ billingSubscription: { updateMany: invoiceClaim } }),
  },
}));

import { runGenerateSubscriptionInvoices } from "@/jobs/billing/generate-subscription-invoices";

runAsRegisteredPlatform();

const sub = {
  id: "sub-1",
  contractId: "ct-1",
  billingAccountId: "ba-1",
  model: "PER_SEAT",
  cycle: "MONTHLY",
  flatFeePaise: null,
  ratePerSeatPaise: 50_000,
  activeSeatCount: 12,
  currentCycleStart: new Date("2027-01-01T00:00:00Z"),
  currentCycleEnd: new Date("2027-02-01T00:00:00Z"),
  nextInvoiceAt: new Date("2027-02-01T00:00:00Z"),
  contract: {
    id: "ct-1",
    paymentTermsDays: 30,
    organization: { id: "org-1", name: "Wipro", slug: "wipro" },
  },
};

const BILLABLE_CONTRACT = {
  organization: { status: { in: ["ACTIVE"] } },
  status: "ACTIVE",
  OR: [{ effectiveTo: null }, { effectiveTo: { gt: expect.any(Date) } }],
};

beforeEach(() => vi.clearAllMocks());

const TERMS_READ = {
  contractId: "ct-1",
  model: "PER_SEAT",
  cycle: "MONTHLY",
  flatFeePaise: null,
  ratePerSeatPaise: 50_000,
  activeSeatCount: 12,
  currentCycleStart: sub.currentCycleStart,
  currentCycleEnd: sub.currentCycleEnd,
};

it("claims a period only while the terms it priced are the row's terms", async () => {
  findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([sub]);
  // A seat added since the read: the row no longer matches, so nothing bills.
  invoiceClaim.mockResolvedValueOnce({ count: 0 });

  const result = await runGenerateSubscriptionInvoices({});

  expect(invoiceClaim).toHaveBeenCalledTimes(1);
  expect(invoiceClaim.mock.calls[0][0].where).toEqual({
    id: "sub-1",
    nextInvoiceAt: { lte: expect.any(Date) },
    ...TERMS_READ,
    contract: BILLABLE_CONTRACT,
  });
  expect(result).toMatchObject({ generated: 0, skipped: 1, failed: 0 });
});

it("reads and claims a renewal reminder only on a contract still billed, at the date and price it states", async () => {
  const nextInvoiceAt = new Date(Date.now() + 86_400_000);
  findMany
    .mockResolvedValueOnce([{ ...sub, nextInvoiceAt }])
    .mockResolvedValueOnce([]);
  // The contract ended between the read and the claim.
  reminderClaim.mockResolvedValueOnce({ count: 0 });

  const result = await runGenerateSubscriptionInvoices({});

  expect(findMany.mock.calls[0][0].where.contract).toEqual(BILLABLE_CONTRACT);
  expect(reminderClaim.mock.calls[0][0].where).toEqual({
    id: "sub-1",
    renewalReminderSentAt: null,
    nextInvoiceAt,
    ...TERMS_READ,
    contract: BILLABLE_CONTRACT,
  });
  expect(notifyRenewal).not.toHaveBeenCalled();
  expect(result.remindersSent).toBe(0);
});
