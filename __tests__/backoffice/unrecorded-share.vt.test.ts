/**
 * @vitest-environment node
 */

/**
 * A row that leaves a released seat's or a class end's refund to a person: the
 * key its refund is sent under, the most that refund may send, and when the row
 * counts as answered.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import {
  answeredUnrecordedShares,
  shareMoneyOf,
  unrecordedShareRowOf,
} from "../../lib/backoffice/unrecorded-share";
import {
  answersUnrecordedShare,
  refundActionLabel,
  type RefundNeed,
} from "../../components/dashboard/backoffice/refunds/refund-needs";
import { namesKnownObligation } from "../../lib/payments/operations/refund-purpose";
import { returnsUndeliveredSessionsOf } from "../../lib/booking/class-series";
import type { PrismaLike } from "../../lib/prisma";

const PAY = "0193b2c4-0000-7000-8000-000000000001";
const ROW = "0193b2c4-0000-7000-8000-0000000000aa";
const CLASS = "0193b2c4-0000-7000-8000-0000000000cc";

const seatRow = (context: Record<string, unknown>) =>
  unrecordedShareRowOf({
    id: ROW,
    correlationId: `seat-share-unrecorded:${PAY}`,
    context: {
      paymentId: PAY,
      appointmentId: null,
      cause: "a ban",
      bankFigurePaise: 0,
      balancePaise: 600_000,
      ...context,
    },
  });

describe("unrecordedShareRowOf", () => {
  it("keys a released seat's refund to its row, and counts it as a seat refund of the payment", () => {
    const row = seatRow({ undeliveredPaise: 600_000 });
    expect(row).toMatchObject({
      id: ROW,
      paymentId: PAY,
      sharePaise: 600_000,
      refundKey: `seat-share:${ROW}:pay:${PAY}`,
    });
    expect(namesKnownObligation(row!.refundKey)).toBe(true);
    expect(returnsUndeliveredSessionsOf(row!.refundKey, PAY)).toBe(true);
  });

  it("sizes a late refund's row by what its release door held", () => {
    const late = {
      refundId: "rf-1",
      refundPaise: 100_000,
      live: "processed",
      at: "2026-12-01T10:00:00Z",
      failedSince: "2026-12-01T09:00:00Z",
      heldPaise: 600_000,
    };
    expect(seatRow({ late })?.sharePaise).toBe(600_000);
    expect(seatRow({ late: { ...late, heldPaise: 0 } })?.sharePaise).toBe(0);
  });

  it("keys a class end's refund under the class, apart from its automatic marker key", () => {
    const row = unrecordedShareRowOf({
      id: ROW,
      correlationId: `class-end-unrecorded:${CLASS}:pay:${PAY}`,
      context: {
        paymentId: PAY,
        classId: CLASS,
        sessionsSold: 8,
        sessionsUnplaced: 2,
        unplacedPaise: 200_000,
        balancePaise: 600_000,
      },
    });
    expect(row?.refundKey).toBe(`class-end:${CLASS}:hand:pay:${PAY}`);
    expect(row?.refundKey).not.toBe(`class-end:${CLASS}:pay:${PAY}`);
    expect(row?.sharePaise).toBe(200_000);
    expect(returnsUndeliveredSessionsOf(row!.refundKey, PAY)).toBe(true);
  });

  it("is null for any other row or a context that does not parse", () => {
    expect(
      unrecordedShareRowOf({
        id: ROW,
        correlationId: `held-paid-seat:o-1:${PAY}`,
        context: { paymentId: PAY },
      }),
    ).toBeNull();
    expect(
      unrecordedShareRowOf({
        id: ROW,
        correlationId: `seat-share-unrecorded:${PAY}`,
        context: { cause: "a ban" },
      }),
    ).toBeNull();
  });
});

describe("shareMoneyOf", () => {
  const row = seatRow({ undeliveredPaise: 600_000, refundIds: ["known"] })!;
  const refund = (amountPaise: number, id: string, key = "ops:x") => ({
    id,
    dedupeKey: key,
    amountPaise,
    status: "SUCCEEDED",
    metadata: null,
    createdAt: undefined,
  });
  const cap = (balancePaise: number, refunds: ReturnType<typeof refund>[]) =>
    shareMoneyOf(row, { refunds, balancePaise, bankFigurePaise: 0 }).capPaise;

  it("is the row's share within what is left on the payment", () => {
    expect(cap(800_000, [])).toBe(600_000);
    expect(cap(400_000, [])).toBe(400_000);
    expect(cap(-1, [])).toBe(0);
  });

  it("takes off refunds the row was not written on, and neither those it was nor the row's own", () => {
    expect(cap(700_000, [refund(100_000, "known")])).toBe(600_000);
    expect(cap(700_000, [refund(100_000, "new")])).toBe(500_000);
    expect(cap(700_000, [refund(100_000, "new", row.refundKey)])).toBe(600_000);
    expect(cap(700_000, [refund(650_000, "new")])).toBe(0);
  });

  it("takes off only what a refund that names its purpose paid of this share", () => {
    const sized = seatRow({
      undeliveredPaise: 600_000,
      returnedPaise: 100_000,
      deliveredOccurrenceIds: ["s1"],
      refundIds: ["known"],
    })!;
    const left = (key: string) =>
      shareMoneyOf(sized, {
        refunds: [refund(100_000, "known"), refund(100_000, "new", key)],
        balancePaise: 800_000,
        bankFigurePaise: 0,
      }).capPaise;
    // Session 1 was delivered before the release; session 3 is in the figure.
    expect(left(`occ:s1:pay:${PAY}`)).toBe(500_000);
    expect(left("incident:inc-1:s1:u-1")).toBe(500_000);
    expect(left(`occ:s3:pay:${PAY}`)).toBe(400_000);
    expect(left("incident:inc-1:s3:u-1")).toBe(400_000);
    expect(left(`dispute-lost:d-1:pay:${PAY}`)).toBe(400_000);
    expect(left("case-recommendation:r-1")).toBe(500_000);
    expect(left("ops:y")).toBe(400_000);
  });

  it("takes every refund off a row that does not name the ones it was written on", () => {
    const unnamed = seatRow({ undeliveredPaise: 600_000 })!;
    expect(
      shareMoneyOf(unnamed, {
        refunds: [refund(200_000, "known")],
        balancePaise: 600_000,
        bankFigurePaise: 0,
      }).capPaise,
    ).toBe(400_000);
  });
});

describe("answeredUnrecordedShares", () => {
  const row = seatRow({ undeliveredPaise: 600_000 })!;
  const db = (refunds: unknown[], closes: unknown[]) =>
    ({
      refund: { findMany: async () => refunds },
      systemEvent: { findMany: async () => closes },
    }) as unknown as PrismaLike;

  it("leaves a row with neither a refund under its key nor a close open", async () => {
    expect(await answeredUnrecordedShares(db([], []), [row])).toEqual(
      new Set(),
    );
  });

  it("answers a row by a live refund under its key, or by its close", async () => {
    expect(
      await answeredUnrecordedShares(db([{ dedupeKey: row.refundKey }], []), [
        row,
      ]),
    ).toEqual(new Set([ROW]));
    expect(
      await answeredUnrecordedShares(
        db([], [{ correlationId: `unrecorded-share-closed:${ROW}` }]),
        [row],
      ),
    ).toEqual(new Set([ROW]));
  });
});

describe("the Refunds list's actions on the row", () => {
  const item = {
    id: ROW,
    message: "left to a person",
    createdAt: "2026-12-01T10:00:00Z",
    paymentId: PAY,
    kind: "seat-share-unrecorded",
    sharePaise: 600_000,
  } as RefundNeed;

  it("offers its own two answers and not the plain refund, whose refund records no purpose", () => {
    expect(answersUnrecordedShare(item)).toBe(true);
    expect(refundActionLabel(item)).toBeNull();
  });

  it("falls back to the plain refund only for a row whose facts did not parse", () => {
    const unread = { ...item, sharePaise: null };
    expect(answersUnrecordedShare(unread)).toBe(false);
    expect(refundActionLabel(unread)).toBe("Issue refund");
  });
});
