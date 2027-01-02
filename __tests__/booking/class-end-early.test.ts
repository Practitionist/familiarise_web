// @vitest-environment node
/**
 * The host ends a class early through the real door: one commit completes it, cancels what is ahead, settles its
 * misses, strikes once and tells everybody. What each seat gets is the whole-class cancel's own sizing, proved in the
 * database tier; here it is a double.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorld,
  HOUR,
  hosted,
  OPEN,
  paidSeat,
  WEEK,
} from "../fixtures/class-move-world";

const money = vi.hoisted(() => ({
  planned: 200_000,
  plans: new Map<string, unknown>(),
  drive: vi.fn(async (..._args: unknown[]) => ({ refundsIssued: 1 })),
}));
vi.mock("../../lib/payments/operations/event-refunds", async (original) => ({
  ...(await original<
    typeof import("../../lib/payments/operations/event-refunds")
  >()),
  classSeriesLedgers: async () => new Map(),
  quoteWholeEventRefunds: async () => ({
    owedPaise: money.planned,
    seats: 1,
    parkedSeats: 0,
    currency: "INR",
  }),
  stampClassEndedEarlyRefundsOwed: async (
    _tx: unknown,
    args: { assertPlanned: (paise: number) => void },
  ) => {
    args.assertPlanned(money.planned);
    return money.plans;
  },
  refundWholeEventPayments: money.drive,
}));

import {
  endClassEarly,
  previewClassEndEarly,
  seatRefundWords,
} from "@/lib/booking/class-end-early";
import { stageAppointmentCompletedEmails } from "@/lib/email/senders/booking";
import { notifyAppointmentCompleted } from "@/lib/novu/service";
import { restoreEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import prisma from "@/lib/prisma";
import { HOST } from "../fixtures/draft-hold-world";
import { freezeDateAt } from "../fixtures/frozen-date";
import { memTable, type Row } from "../fixtures/mem-db";

const NOW = new Date(OPEN.getTime() + WEEK + 2 * 24 * HOUR);

/** Four weekly sessions, two held; Asha paid by card and Ben sits free. */
function world({ held = 2, status = "SCHEDULED" } = {}) {
  const w = buildWorld("weekly", 4, [
    paidSeat("asha"),
    paidSeat("ben", { payment: { amountPaise: 0 } }),
    paidSeat("cara", { seat: { status: "HELD" } }),
  ]);
  const mine = w.occurrences.rows.filter((r) => r.appointmentId === "class");
  for (const row of mine) {
    Object.assign(row, { outcomeAt: null, deletedAt: null });
    if (Number(row.ordinal) <= held) row.completionStatus = "COMPLETED";
  }
  const missed = mine.find((row) => row.id === "missed") as Row;
  missed.ordinal = 3;
  const cls: Row = {
    id: "class-event",
    status,
    classPlan: { totalSessions: 4 },
    appointment: { id: "class", deletedAt: null, occurrences: [] },
  };
  const table = memTable([cls]);
  const parts = {
    class: { ...table, findUniqueOrThrow: table.findUnique },
    appointment: { findFirst: vi.fn(async () => ({ id: "extra-1" })) },
  };
  Object.assign(w.tx, parts);
  Object.assign(prisma, parts);
  const statusOf = (ordinal: number) =>
    mine
      .filter((r) => r.ordinal === ordinal && r.id !== "missed")
      .map((r) => r.completionStatus)[0];
  return { ...w, cls, missed, mine, statusOf };
}

const end = (over = {}) =>
  endClassEarly({
    hosted,
    actorUserId: HOST.userId,
    byExpert: true,
    expectedRefundPaise: 200_000,
    ...over,
  });
const strikes = (w: ReturnType<typeof world>) =>
  w.tx.systemEvent.rows.filter((r) =>
    String(r.message).startsWith("Expert reliability strike"),
  );

beforeEach(() => {
  vi.clearAllMocks();
  freezeDateAt(NOW.toISOString());
  money.plans = new Map([
    [
      "pay-asha",
      { kind: "owe", marker: { paymentId: "pay-asha", amountPaise: 200_000 } },
    ],
    ["pay-ben", { kind: "settled", free: true }],
  ]);
});
afterEach(() => vi.useRealTimers());

describe("ending a class early", () => {
  it("completes it, cancels what is ahead without a miss, and settles the missed session it pays for", async () => {
    const w = world();
    await expect(end()).resolves.toMatchObject({ held: 2, sold: 4 });
    expect(w.cls.status).toBe("COMPLETED");
    expect([1, 2, 3, 4].map(w.statusOf)).toEqual([
      "COMPLETED",
      "COMPLETED",
      "CANCELLED",
      "CANCELLED",
    ]);
    const ahead = w.mine.filter(
      (r) => r.completionStatus === "CANCELLED" && r.id !== "missed",
    );
    for (const row of ahead) {
      expect(row.deletedAt).toEqual(NOW);
      expect(row.hostCancelledAt ?? null).toBeNull();
    }
    expect(w.missed.seatsSettledAt).toEqual(NOW);
    expect(restoreEarningsHold).toHaveBeenCalledTimes(1);
    expect(money.drive).toHaveBeenCalledWith(
      "class",
      "class-event",
      "class ended early by the host (2 of 4 sessions held)",
      HOST.userId,
      { plans: money.plans },
    );
  });

  it("cancels the extra sessions still ahead and leaves one that ran", async () => {
    const w = world();
    const extra = (id: string, startsAt: Date): Row => ({
      id,
      appointmentId: id,
      appointment: { extraOfAppointmentId: "class" },
      isTentative: false,
      deletedAt: null,
      completionStatus: "SCHEDULED",
      startsAt,
    });
    const ran = extra("ran", new Date(NOW.getTime() - HOUR));
    const ahead = extra("ahead", new Date(NOW.getTime() + WEEK));
    w.occurrences.rows.push(ran, ahead);
    await end();
    expect([ran, ahead].map((row) => row.completionStatus)).toEqual([
      "SCHEDULED",
      "CANCELLED",
    ]);
  });

  it("keeps the seats and gives back only a place still held by a checkout", async () => {
    const w = world();
    await end();
    expect(
      w.tx.appointmentParticipant.rows.map((s) => [s.userId, s.status]),
    ).toEqual([
      ["asha", "CONFIRMED"],
      ["ben", "CONFIRMED"],
      ["cara", "CANCELLED"],
    ]);
  });

  it("strikes the expert once in all, and nobody when an operator ends it", async () => {
    const w = world();
    await end();
    expect(strikes(w)).toHaveLength(1);
    const other = world();
    await end({ byExpert: false, actorUserId: "operator" });
    expect(strikes(other)).toHaveLength(0);
  });

  it("tells each learner how many sessions ran and what comes back, and a free seat no money", async () => {
    world();
    await end();
    const told = vi
      .mocked(notifyAppointmentCompleted)
      .mock.calls.map(([users, payload]) => [users, payload.endedEarlyText]);
    expect(told).toEqual([
      [
        ["asha"],
        expect.stringMatching(
          /^2 of 4 sessions ran\. Its extra sessions are cancelled too\. Your ₹2,000\.00 refund/,
        ),
      ],
      [["ben"], "2 of 4 sessions ran. Its extra sessions are cancelled too."],
    ]);
    expect(notifyAppointmentCompleted).toHaveBeenCalledWith(
      ["asha"],
      expect.anything(),
      expect.objectContaining({
        required: { kind: "CANCELLED_BY_HOST", recipients: ["asha"] },
      }),
    );
    expect(stageAppointmentCompletedEmails).toHaveBeenCalledTimes(2);
  });

  it("answers a repeat with nothing refunded, struck or told again", async () => {
    const w = world();
    await end();
    vi.clearAllMocks();
    await expect(end()).resolves.toEqual({ held: 2, sold: 4, refund: null });
    expect(money.drive).not.toHaveBeenCalled();
    expect(notifyAppointmentCompleted).not.toHaveBeenCalled();
    expect(strikes(w)).toHaveLength(1);
  });

  it("refuses when the figure is not the one shown, before anything is told or sent", async () => {
    world();
    await expect(end({ expectedRefundPaise: 1 })).rejects.toMatchObject({
      code: "CLASS_END_QUOTE_CHANGED",
      message: expect.stringContaining("₹2,000.00"),
    });
    expect(notifyAppointmentCompleted).not.toHaveBeenCalled();
    expect(money.drive).not.toHaveBeenCalled();
  });

  it.each([
    ["before any session was held", { held: 0 }, /Cancel the class instead/],
    ["once it is cancelled", { status: "CANCELLED" }, /running/],
    ["once it completed by itself", { status: "COMPLETED" }, /running/],
  ])(
    "is refused %s, and the preview says the same",
    async (_l, over, words) => {
      const w = world(over);
      await expect(end()).rejects.toMatchObject({
        code: "CLASS_END_NOT_ALLOWED",
        message: expect.stringMatching(words),
      });
      expect(w.cls.status).toBe("status" in over ? over.status : "SCHEDULED");
      await expect(previewClassEndEarly(hosted)).resolves.toMatchObject({
        refusal: expect.stringMatching(words),
        refundPaise: null,
      });
    },
  );

  it("is refused from 15 minutes before a session until it is over", async () => {
    world();
    // The third session starts in ten minutes.
    freezeDateAt(
      new Date(OPEN.getTime() + 2 * WEEK + 8 * HOUR - 600_000).toISOString(),
    );
    await expect(end()).rejects.toMatchObject({
      message: expect.stringContaining("in progress"),
    });
  });

  it("previews the figure the door is bound to", async () => {
    world();
    await expect(previewClassEndEarly(hosted)).resolves.toEqual({
      held: 2,
      sold: 4,
      refusal: null,
      refundPaise: 200_000,
      seats: 1,
      supportSeats: 0,
      hasExtras: true,
    });
  });
});

it("words what each seat gets by how it was paid", () => {
  const owe = { kind: "owe", marker: { amountPaise: 50_000 } } as never;
  expect(seatRefundWords(owe, "pay_card")).toMatch(/₹500\.00/);
  expect(seatRefundWords(owe, "org_wallet_1")).toMatch(/organisation/);
  const byMember = (refundPaise: number, cancelledPaise: number) =>
    ({ ...(owe as object), member: { refundPaise, cancelledPaise } }) as never;
  expect(seatRefundWords(byMember(32_981, 0), "org_invoice_1")).toMatch(
    /₹329\.81 refund has started/,
  );
  expect(seatRefundWords(byMember(0, 32_981), "org_invoice_1")).toMatch(
    /no longer need to pay/,
  );
  expect(seatRefundWords({ kind: "parked" }, "pay_card")).toMatch(/Our team/);
  expect(seatRefundWords({ kind: "settled" }, "pay_card")).toBe("");
});
