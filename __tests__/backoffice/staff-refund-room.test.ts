/**
 * @jest-environment node
 */

/**
 * What a staff member may still refund before the rolling limit: the figure
 * the refund dialog shows and the refusal of a refund above it come from one
 * function, read from the member's own audit rows of the last 24 hours.
 */

interface MockOpsRow {
  actorUserId: string | null;
  action: string;
  after: unknown;
  createdAt: Date;
}

const mockUsers = [
  { id: "staff-1", name: "Asha", role: "STAFF" },
  { id: "staff-2", name: "Bela", role: "STAFF" },
  { id: "admin-1", name: "Chitra", role: "ADMIN" },
];
const mockOpsRows: MockOpsRow[] = [];
const mockRecommendations: {
  id?: string;
  paymentId: string;
  amountPaise: number;
  isApproved: boolean | null;
}[] = [];
const mockUserFindMany = jest.fn();
const mockRecFindMany = jest.fn();

type OpsWhere = {
  actorUserId?: string | { in: string[] };
  action?: { in: string[] };
  createdAt?: { gte: Date };
};

function matchesOps(row: MockOpsRow, where: OpsWhere) {
  const actor = where.actorUserId;
  if (typeof actor === "string" && row.actorUserId !== actor) return false;
  if (
    actor &&
    typeof actor === "object" &&
    !actor.in.includes(row.actorUserId ?? "")
  )
    return false;
  if (where.action && !where.action.in.includes(row.action)) return false;
  if (where.createdAt && row.createdAt < where.createdAt.gte) return false;
  return true;
}

jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn(),
  releaseLock: jest.fn(),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: async (args: {
        where: { id?: string; role?: string | { in: string[] } };
        select?: { Payment?: unknown };
      }) => {
        // The target read (payments by buyer) finds none in these fixtures.
        if (args.select?.Payment) return [];
        mockUserFindMany(args);
        const { id, role } = args.where;
        return mockUsers.filter(
          (u) =>
            (id === undefined || u.id === id) &&
            (role === undefined ||
              (typeof role === "string"
                ? u.role === role
                : role.in.includes(u.role))),
        );
      },
      count: async () => mockUsers.length,
    },
    opsActionLog: {
      findMany: async ({ where }: { where: OpsWhere }) =>
        mockOpsRows
          .filter((row) => matchesOps(row, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    },
    refund: { findMany: async () => [] },
    payment: { findMany: async () => [] },
    supportFinancialRecommendation: {
      findMany: async (args: {
        where: {
          paymentId: { in: string[] };
          isApproved: boolean;
          id?: { not: string };
        };
      }) => {
        mockRecFindMany(args);
        const { paymentId, isApproved, id } = args.where;
        return mockRecommendations.filter(
          (r) =>
            paymentId.in.includes(r.paymentId) &&
            r.isApproved === isApproved &&
            (id === undefined || r.id !== id.not),
        );
      },
    },
  },
}));

import prisma from "../../lib/prisma";
import { istDayStart } from "../../lib/compliance/ist-period";
import {
  assertBoundedRefund,
  committedSupportPaiseByPayment,
  rollingRefundPaise,
  staffRefundRoomPaise,
} from "../../lib/support/money-policy";
import { STAFF_REFUND_ROLLING_PAISE } from "../../lib/support/staff-refund-limits";

// 07:30 IST on 22 Oct; the IST day began at 2026-10-21T18:30Z.
const NOW = new Date("2026-10-22T02:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

function row(
  actorUserId: string,
  action: string,
  after: unknown,
  createdAt: Date,
): MockOpsRow {
  return { actorUserId, action, after, createdAt };
}

const refund = (
  actor: string,
  paymentId: string,
  movedPaise: number,
  at: Date,
) =>
  row(
    actor,
    "support.refund.review",
    { status: "SUCCEEDED", isApproved: true, paymentId, movedPaise },
    at,
  );

beforeEach(() => {
  mockOpsRows.length = 0;
  mockRecommendations.length = 0;
});

describe("istDayStart", () => {
  it("starts the day at IST midnight, not UTC midnight", () => {
    expect(istDayStart(NOW).toISOString()).toBe("2026-10-21T18:30:00.000Z");
    expect(
      istDayStart(new Date("2026-10-21T18:29:59.000Z")).toISOString(),
    ).toBe("2026-10-20T18:30:00.000Z");
  });
});

describe("committedSupportPaiseByPayment", () => {
  it("sums approved remedies per payment across operators", async () => {
    mockRecommendations.push(
      { paymentId: "pay-1", amountPaise: 200_000, isApproved: true },
      { paymentId: "pay-1", amountPaise: 100_000, isApproved: true },
      { paymentId: "pay-1", amountPaise: 900_000, isApproved: false },
      { paymentId: "pay-2", amountPaise: 50_000, isApproved: true },
    );
    const committed = await committedSupportPaiseByPayment(prisma, [
      "pay-1",
      "pay-2",
      "pay-3",
    ]);
    expect(Object.fromEntries(committed)).toEqual({
      "pay-1": 300_000,
      "pay-2": 50_000,
    });
  });

  it("skips the query when there are no payments", async () => {
    mockRecFindMany.mockClear();
    expect((await committedSupportPaiseByPayment(prisma, [])).size).toBe(0);
    expect(mockRecFindMany).not.toHaveBeenCalled();
  });

  it("leaves out only the excluded recommendation", async () => {
    mockRecommendations.push(
      {
        id: "rec-1",
        paymentId: "pay-1",
        amountPaise: 200_000,
        isApproved: true,
      },
      {
        id: "rec-2",
        paymentId: "pay-1",
        amountPaise: 100_000,
        isApproved: true,
      },
      {
        id: "rec-3",
        paymentId: "pay-1",
        amountPaise: 900_000,
        isApproved: null,
      },
      {
        id: "rec-4",
        paymentId: "pay-2",
        amountPaise: 50_000,
        isApproved: true,
      },
    );
    mockRecFindMany.mockClear();
    const committed = await committedSupportPaiseByPayment(
      prisma,
      ["pay-1", "pay-2"],
      { excludeRecommendationId: "rec-1" },
    );
    expect(Object.fromEntries(committed)).toEqual({
      "pay-1": 100_000,
      "pay-2": 50_000,
    });
    expect(mockRecFindMany).toHaveBeenCalledWith({
      where: {
        paymentId: { in: ["pay-1", "pay-2"] },
        isApproved: true,
        id: { not: "rec-1" },
      },
      select: { paymentId: true, amountPaise: true },
    });
  });

  it("adds no id filter without an exclusion", async () => {
    mockRecFindMany.mockClear();
    await committedSupportPaiseByPayment(prisma, ["pay-1"]);
    await committedSupportPaiseByPayment(prisma, ["pay-1"], {});
    for (const [args] of mockRecFindMany.mock.calls)
      expect(args.where).toEqual({
        paymentId: { in: ["pay-1"] },
        isApproved: true,
      });
    expect(mockRecFindMany).toHaveBeenCalledTimes(2);
  });
});

describe("staffRefundRoomPaise", () => {
  const cancel = (after: Record<string, unknown>, at = ago(2)) =>
    row(
      "staff-1",
      "appointment.cancel.platform",
      { status: "SUCCEEDED", ...after },
      at,
    );
  const room = () => staffRefundRoomPaise(prisma, "staff-1", NOW);

  it("is the whole limit for a member who has refunded nothing", async () => {
    expect(await room()).toBe(STAFF_REFUND_ROLLING_PAISE);
  });

  it("is the limit less what the member's own rows moved in the last 24 hours", async () => {
    mockOpsRows.push(
      // 15:30 IST yesterday: inside the last 24 hours, outside today.
      refund("staff-1", "pay-1", 100_000, ago(16)),
      // 01:30 IST today.
      refund("staff-1", "pay-2", 50_000, ago(6)),
      // Older than 24 hours, and another member's refund: neither counts.
      refund("staff-1", "pay-3", 999_999, ago(30)),
      refund("staff-2", "pay-4", 200_000, ago(1)),
    );
    expect(await rollingRefundPaise(prisma, "staff-1", NOW)).toBe(150_000);
    expect(await room()).toBe(STAFF_REFUND_ROLLING_PAISE - 150_000);
  });

  it("counts platform cancels toward the limit, like a case refund", async () => {
    mockOpsRows.push(
      refund("staff-1", "pay-1", 400_000, ago(2)),
      cancel({
        paymentIds: ["pay-9"],
        movedPaise: 300_000,
        charges: [{ paymentId: "pay-9", newPaise: 300_000 }],
      }),
    );
    expect(await room()).toBe(STAFF_REFUND_ROLLING_PAISE - 700_000);
  });

  it("reads a failed attempt and a negative movedPaise as zero", async () => {
    mockOpsRows.push(
      refund("staff-1", "pay-1", -50_000, ago(1)),
      cancel({ paymentIds: ["pay-2"], movedPaise: -20_000 }),
      row(
        "staff-1",
        "support.refund.review",
        { status: "FAILED", code: "STAFF_DAILY_LIMIT" },
        ago(1),
      ),
    );
    expect(await rollingRefundPaise(prisma, "staff-1", NOW)).toBe(0);
    expect(await room()).toBe(STAFF_REFUND_ROLLING_PAISE);
  });

  it("never goes below zero", async () => {
    mockOpsRows.push(
      refund("staff-1", "pay-1", STAFF_REFUND_ROLLING_PAISE + 10_000, ago(1)),
    );
    expect(await room()).toBe(0);
  });
});

describe("assertBoundedRefund refuses exactly above the room", () => {
  const staff = { userId: "staff-1", role: "STAFF" as const };
  const charge = (paymentId: string, newPaise: number) => ({
    paymentId,
    newPaise,
    priorPaise: 0,
  });
  /** Charges of at most ₹5,000 a payment that add up to `totalPaise`. */
  const chargesOf = (totalPaise: number) => {
    const charges = [];
    for (let left = totalPaise, n = 0; left > 0; left -= 500_000, n += 1) {
      charges.push(charge(`pay-${n}`, Math.min(left, 500_000)));
    }
    return charges;
  };
  const attempt = (totalPaise: number) =>
    assertBoundedRefund(prisma, staff, chargesOf(totalPaise), NOW);

  it.each([
    ["below", 2_999_999],
    ["at", 3_000_000],
  ])(
    "passes a refund that brings 24 hours %s ₹30,000",
    async (_label, totalPaise) => {
      mockOpsRows.push(refund("staff-1", "pay-a", 2_000_000, ago(2)));
      await expect(attempt(totalPaise - 2_000_000)).resolves.toBeUndefined();
    },
  );

  it("refuses a refund that brings 24 hours one paisa above ₹30,000, and names the limit", async () => {
    mockOpsRows.push(refund("staff-1", "pay-a", 2_000_000, ago(2)));
    expect(await staffRefundRoomPaise(prisma, "staff-1", NOW)).toBe(1_000_000);
    await expect(attempt(1_000_001)).rejects.toMatchObject({
      code: "STAFF_DAILY_LIMIT",
      message: expect.stringContaining("₹30,000"),
    });
  });

  it("refuses any refund once the room is zero", async () => {
    mockOpsRows.push(
      refund("staff-1", "pay-a", STAFF_REFUND_ROLLING_PAISE + 10_000, ago(1)),
    );
    expect(await staffRefundRoomPaise(prisma, "staff-1", NOW)).toBe(0);
    await expect(attempt(1)).rejects.toMatchObject({
      code: "STAFF_DAILY_LIMIT",
    });
  });

  it("does not bound an admin", async () => {
    mockOpsRows.push(
      refund("admin-1", "pay-a", STAFF_REFUND_ROLLING_PAISE, ago(1)),
    );
    await expect(
      assertBoundedRefund(
        prisma,
        { userId: "admin-1", role: "ADMIN" },
        [charge("pay-b", 2_000_000)],
        NOW,
      ),
    ).resolves.toBeUndefined();
  });
});
