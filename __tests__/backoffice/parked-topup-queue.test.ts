/** @jest-environment node */

/**
 * Stuck work lists a wallet top-up the orphan sweep parked on an amount
 * mismatch, read by the park note's marker; an unparked top-up is not listed.
 */

const NOW = new Date("2026-12-08T10:00:00Z");
const HOUR = 3_600_000;
const MARKER = "capture amount mismatch, parked";
const PARKED_AT = new Date(NOW.getTime() - 2 * HOUR);

/** A Prisma double whose missing model or method throws instead of reading as absent. */
function strict<T extends object>(name: string, impl: T): T {
  return new Proxy(impl, {
    get(target, key) {
      if (typeof key === "symbol" || key === "then" || key in target) {
        return Reflect.get(target, key);
      }
      throw new Error(`Prisma double has no ${name}.${String(key)}`);
    },
  });
}

type TopUpWhere = { notes?: { contains?: string } };
const isParkedRead = (where: TopUpWhere) => where.notes?.contains === MARKER;

/** The rows the queue's `select` returns: one parked, one only captured. */
const mockParked = {
  id: "wt_1",
  providerOrderId: "we_1",
  providerPaymentId: "pay_1",
  amountPaise: 100000,
  status: "PENDING",
  notes: `razorpay_order=order_A1; ${MARKER}: captured 80000 paise as pay_1 at ${PARKED_AT.toISOString()}`,
  capturedAt: new Date(NOW.getTime() - 3 * HOUR),
  createdAt: new Date(NOW.getTime() - 4 * HOUR),
  billingAccount: { ownerOrgId: "org_1", organization: { name: "Acme" } },
};
const mockUnparked = {
  ...mockParked,
  id: "wt_2",
  providerOrderId: "we_2",
  providerPaymentId: "pay_2",
  notes: "razorpay_order=order_B2",
};

const mockEmpty = (name: string) =>
  strict(name, {
    findMany: jest.fn(async () => []),
    count: jest.fn(async () => 0),
  });
const mockTopUpFindMany = jest.fn(async (args: { where: TopUpWhere }) =>
  [mockParked, mockUnparked].filter(
    (t) => !isParkedRead(args.where) || t.notes.includes(MARKER),
  ),
);
const mockDb = strict("prisma", {
  payment: mockEmpty("payment"),
  walletTopUp: strict("walletTopUp", {
    findMany: mockTopUpFindMany,
    count: jest.fn(async () => 1),
  }),
  consultantPayout: mockEmpty("consultantPayout"),
  organizationPayout: mockEmpty("organizationPayout"),
  organizationInvoice: mockEmpty("organizationInvoice"),
  dispute: mockEmpty("dispute"),
  webhookEvent: mockEmpty("webhookEvent"),
  failedEmail: mockEmpty("failedEmail"),
  notificationOutbox: mockEmpty("notificationOutbox"),
  parkedCapture: mockEmpty("parkedCapture"),
  $queryRaw: jest.fn(async () => []),
});
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));

import { readNeedsAttention } from "@/lib/backoffice/needs-attention";

it("lists a parked top-up with its org, both amounts, its payment and when it was parked, and no money action", async () => {
  const queues = await readNeedsAttention(NOW);

  const queue = queues.find((q) => q.key === "parkedTopUps");
  expect(queue).toMatchObject({
    label: "Top-ups parked on amount mismatch",
    money: true,
    limitMs: 0,
  });
  expect(queue?.note).toContain("05-money-runbooks.md");
  expect(queue?.items).toEqual({
    total: 1,
    newest: [],
    oldest: [
      {
        id: "pay_1",
        state: "Acme: ₹1,000.00 expected, ₹800.00 captured",
        ageMs: 2 * HOUR,
        attempts: null,
        lastError: "Top-up we_1, PENDING",
        links: [{ label: "Organisation", path: "organizations/org_1" }],
      },
    ],
  });

  const read = mockTopUpFindMany.mock.calls.find(([args]) =>
    isParkedRead(args.where),
  );
  expect(read?.[0].where).toEqual({
    status: { in: ["PENDING", "FAILED"] },
    providerPaymentId: { not: null },
    notes: { contains: MARKER },
  });
});
