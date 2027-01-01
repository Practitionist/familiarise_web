/**
 * @vitest-environment node
 */

/**
 * a mentorship's earnings are delivery-enforced escrow: ONE PENDING
 * tranche per cycle, `holdUntilAt` NULL until the cycle's last session
 * completes. The rows must sum to the fee and the pool exactly, with every
 * floored paisa on tranche 0, or EARNINGS_LEDGER_DRIFT fires against the
 * one booking journal the accrual still posts.
 */

import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
const PAYMENT_ID = "pay-sub-1";
const APPOINTMENT_ID = "appt-sub-1";
const PROFILE_ID = "cp-1";

vi.mock("../../lib/feature-flags", () => ({ ENABLE_HOST_ORGS: false }));
// Collaborator splits are webinar/class only; the module drags Stream and
// Better Auth in through its imports, so it is stubbed like the sibling suites.
vi.mock("../../lib/collaborators/revenue-split", () => ({
  calculateRevenueSplit: vi.fn(),
}));
vi.mock("../../lib/api/organizations/rate-card", () => ({
  resolveEffectiveRateCard: vi.fn(),
}));

type EarningsCreate = {
  grossAmountPaise: number;
  platformFeePaise: number;
  expertSharePaise: number;
  cycleOrdinal: number | null;
  holdUntilAt: Date | null;
  status: string;
};

let created: EarningsCreate[] = vi.hoisted(() => []);
let mentorshipRow: unknown = vi.hoisted(() => null);

// What followed the capture has its own database suite; these sales have nothing after them.
vi.mock("../../lib/payments/operations/late-accrual", () => ({
  settleLateAccrualTx: vi.fn(),
}));
vi.mock("../../lib/prisma", () => {
  const tx = {
    expertEarnings: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(async ({ data }: { data: EarningsCreate }) => {
        created.push(data);
        return { id: `earn-${created.length}`, ...data };
      }),
      // Tranche 0 is created alone (its id is the owner id); the rest land in
      // one createMany.
      createMany: vi.fn(async ({ data }: { data: EarningsCreate[] }) => {
        created.push(...data);
        return { count: data.length };
      }),
    },
    appointment: {
      findUnique: vi.fn(async function () {
        return { mentorship: mentorshipRow };
      }),
    },
    orgMembership: { findFirst: vi.fn().mockResolvedValue(null) },
    bookingUtilization: { findUnique: vi.fn().mockResolvedValue(null) },
    paymentLeg: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    overageEvent: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    supportCase: { findMany: vi.fn(async () => []) },
    ledgerTransaction: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "ltxn-1" }),
    },
    ledgerAccount: {
      createMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    // B2C take rate: no fee schedule row (marketplace fallback), no waiver, no stored owner.
    platformFeeSchedule: { findFirst: vi.fn().mockResolvedValue(null) },
    expertFeeWaiver: { findFirst: vi.fn().mockResolvedValue(null) },
    expertCustomerRelationship: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    payment: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  return {
    __esModule: true,
    default: {
      $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
      appointmentOccurrence: { findFirst: vi.fn().mockResolvedValue(null) },
    },
  };
});

import { createEarningsFromPayment } from "@/lib/payments/payouts/earnings-service";

function payment(originalAmount: number) {
  return {
    id: PAYMENT_ID,
    amountPaise: Math.round(originalAmount * 1.18),
    originalAmountPaise: originalAmount,
    taxAmountPaise: Math.round(originalAmount * 0.18),
    appointmentId: APPOINTMENT_ID,
    organizationId: null,
    billingAccountId: null,
    createdAt: new Date("2026-09-01T00:00:00Z"),
    appointment: { expertProfile: { id: PROFILE_ID } },
  } as unknown as Parameters<typeof createEarningsFromPayment>[0]["payment"];
}

beforeEach(() => {
  created = [];
  mentorshipRow = null;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

it("10 sessions at 3 per week → 4 tranches summing exactly to the fee and the pool, residual on 0", async () => {
  mentorshipRow = {
    sessionsTotal: 10,
    mentorshipPlan: {
      totalSessions: 10,
      sessionsPerWeek: 3,
      durationInMonths: 1,
    },
  };
  // An amount that does not divide: 20% fee = 20 001, pool = 80 004.
  const gross = 100_005;

  const ownerId = await createEarningsFromPayment({
    payment: payment(gross),
    appointmentType: "MENTORSHIP",
    teamAt: new Date("2026-10-09T10:00:00Z"),
  });

  expect(ownerId).toBe("earn-1");
  expect(created.map((r) => r.cycleOrdinal)).toEqual([0, 1, 2, 3]);
  expect(created.every((r) => r.holdUntilAt === null)).toBe(true);
  expect(created.every((r) => r.status === "PENDING")).toBe(true);

  const fee = Math.floor((gross * 20) / 100);
  const pool = gross - fee;
  const sum = (k: keyof EarningsCreate) =>
    created.reduce((s, r) => s + (r[k] as number), 0);
  expect(sum("platformFeePaise")).toBe(fee);
  expect(sum("expertSharePaise")).toBe(pool);
  expect(sum("grossAmountPaise")).toBe(gross);

  // Tranches 1 and 2 hold 3 sessions, tranche 3 holds the short tail of 1;
  // tranche 0 is 3 sessions plus the floored remainder.
  expect(created[1].expertSharePaise).toBe(Math.floor((pool * 3) / 10));
  expect(created[3].expertSharePaise).toBe(Math.floor((pool * 1) / 10));
  expect(created[0].expertSharePaise).toBeGreaterThanOrEqual(
    created[1].expertSharePaise,
  );
});

it("a non-subscription payment keeps its single row with a stamped hold and no ordinal", async () => {
  await createEarningsFromPayment({
    payment: payment(50_000),
    appointmentType: "CONSULTATION",
    teamAt: new Date("2026-10-09T10:00:00Z"),
  });

  expect(created).toHaveLength(1);
  expect(created[0].cycleOrdinal).toBeUndefined();
  expect(created[0].holdUntilAt).toBeInstanceOf(Date);
});

it("new earnings look for an open support case still holding their payment", async () => {
  const db = (
    (await import("../../lib/prisma")) as unknown as {
      default: {
        $transaction: (fn: (t: unknown) => unknown) => Promise<unknown>;
      };
    }
  ).default;
  const tx = (await db.$transaction(async (t) => t)) as {
    supportCase: { findMany: Mock };
  };
  tx.supportCase.findMany.mockClear();

  await createEarningsFromPayment({
    payment: payment(50_000),
    appointmentType: "CONSULTATION",
    teamAt: new Date("2026-10-09T10:00:00Z"),
  });

  expect(tx.supportCase.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        OR: [
          { appointmentId: APPOINTMENT_ID },
          {
            subjects: {
              some: {
                subjectType: "PAYMENT",
                subjectId: { in: [PAYMENT_ID] },
              },
            },
          },
        ],
      }),
    }),
  );
});
