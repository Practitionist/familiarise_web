/**
 * The class session return ledger on real Postgres: a session gets back at most its unit whichever door writes,
 * a release closes what it settles, a failed refund gives back, units follow the payment's amount, and the
 * table's own guards refuse a write that goes around the writer.
 */
import { randomUUID } from "node:crypto";
import prisma, { type Tx } from "../../../lib/prisma";
import {
  closeSeatSessionsTx,
  giveBackSessionReturnsTx,
  lockSessionReturnPaymentTx,
  recordSessionReturnTx,
  retakeSessionReturnsTx,
  returnSessionCreditsTx,
  SESSION_RETURN_OVER_PREFIX,
} from "../../../lib/booking/session-returns";
import { seedHost } from "./harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
  soldSessions,
} from "./harness-class-series";
import { spendReferralCredit } from "./harness-seat-leave";
import { seedSeatBuyer } from "./harness-seats";

const UNIT = 100_000;

const inTx = <T>(run: (tx: Tx) => Promise<T>) =>
  prisma.$transaction(run, { timeout: 20_000 });

/** Thrown inside a fixture's transaction when the ledger refuses, so the refund row rolls back as a rail's does. */
class Refused extends Error {}

/** Runs a door's transaction; a ledger refusal rolls it back and reads "refused", as the rails throw it. */
const doorTx = (run: (tx: Tx) => Promise<string>) =>
  inTx(async (tx) => {
    const outcome = await run(tx);
    if (outcome === "refused") throw new Refused();
    return outcome;
  }).catch((error: unknown) => {
    if (error instanceof Refused) return "refused";
    throw error;
  });

/** A ₹`price` card seat on a class of `sessions`, the first `delivered` held, sold every session. */
async function cardSeat(price: number, sessions: number, delivered = 1) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, { price, sessions, delivered });
  const { paymentId } = await seatClassBuyer(cls, { price, sessions });
  return { cls, paymentId, occ: (n: number) => cls.occurrenceIds[n - 1] };
}

/** A seat paid wholly in referral credit worth `creditPaise`, sold every one of `sessions`. */
async function creditSeat(
  appointmentId: string,
  creditPaise: number,
  sessions: number,
) {
  const { userId } = await seedSeatBuyer();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(0),
      originalAmountPaise: BigInt(creditPaise),
      paymentMethod: "NONE",
      paymentIntent: `free_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId,
      isMockPayment: true,
    },
    select: { id: true },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      ...soldSessions(sessions),
    },
  });
  await spendReferralCredit(userId, payment.id, creditPaise);
  return { paymentId: payment.id };
}

/** A gateway refund row for `paise` on the payment, as a rail reserves it. */
const refundRow = (tx: Tx, paymentId: string, paise: number) =>
  tx.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(paise),
      status: "PENDING",
      refundId: `pending_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
    select: { id: true },
  });

/** One door refunding `paise` for the session an occurrence carries, as the reservation does: payment locked first. */
const refundSession = (
  paymentId: string,
  occurrenceId: string,
  paise: number,
  key = `occ:${occurrenceId}:pay:${paymentId}`,
) =>
  doorTx(async (tx) => {
    await lockSessionReturnPaymentTx(tx, paymentId);
    const row = await refundRow(tx, paymentId, paise);
    return recordSessionReturnTx(tx, {
      paymentId,
      occurrenceId,
      paise,
      kind: "REFUND",
      sourceKey: `${key}:${row.id}`,
      refundId: row.id,
      paymentLocked: true,
    });
  });

const refundCount = (paymentId: string) =>
  prisma.refund.count({ where: { paymentId } });

const rows = (paymentId: string) =>
  prisma.sessionReturn.findMany({
    where: { paymentId },
    orderBy: { ordinal: "asc" },
    select: {
      ordinal: true,
      unitPaise: true,
      capPaise: true,
      returnedPaise: true,
      closedAt: true,
    },
  });

const row = async (paymentId: string, ordinal: number) =>
  (await rows(paymentId)).find((r) => r.ordinal === ordinal);

/** Moves the card payment's amount and its one leg together, as an organisation carve or credit note does. */
const setAmount = (paymentId: string, paise: number) =>
  prisma.$transaction([
    prisma.payment.update({
      where: { id: paymentId },
      data: { amountPaise: BigInt(paise) },
    }),
    prisma.paymentLeg.updateMany({
      where: { paymentId },
      data: { amountPaise: BigInt(paise) },
    }),
  ]);

describe("one session, many doors", () => {
  it("₹3,000 seat: the leave closes sessions 2 and 3 for ₹2,000, then an operator's ₹1,000 for session 2 is refused", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    expect(
      await inTx((tx) =>
        closeSeatSessionsTx(tx, {
          paymentId,
          ordinals: [2, 3],
          paise: 2 * UNIT,
          sourceKey: `seat-leave:x:pay:${paymentId}`,
        }),
      ),
    ).toBe("recorded");
    expect(await refundSession(paymentId, occ(2), UNIT)).toBe("refused");
    expect(await row(paymentId, 2)).toMatchObject({
      returnedPaise: UNIT,
      capPaise: UNIT,
    });
  });

  it("the other order: session 2's ₹1,000 first, then the leave pays ₹1,000 for session 3 and may not pay ₹2,000", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    expect(await refundSession(paymentId, occ(2), UNIT)).toBe("recorded");
    const leave = (paise: number) =>
      inTx((tx) =>
        closeSeatSessionsTx(tx, {
          paymentId,
          ordinals: [2, 3],
          paise,
          sourceKey: `seat-leave:x:pay:${paymentId}`,
        }),
      );
    expect(await leave(2 * UNIT)).toBe("refused");
    expect(await leave(UNIT)).toBe("recorded");
    expect((await rows(paymentId)).map((r) => r.returnedPaise)).toEqual([
      UNIT,
      UNIT,
    ]);
  });

  it("an owed marker's ₹1,000 and its own drive under the same key are one return; another key's ₹1,000 is refused", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    const marker = `occ:${occ(2)}:pay:${paymentId}`;
    expect(
      await inTx((tx) =>
        recordSessionReturnTx(tx, {
          paymentId,
          occurrenceId: occ(2),
          paise: UNIT,
          kind: "OWED_MARKER",
          sourceKey: marker,
        }),
      ),
    ).toBe("recorded");
    expect(await refundSession(paymentId, occ(2), UNIT, marker)).toBe(
      "refused",
    );
    expect(
      await inTx(async (tx) => {
        const r = await refundRow(tx, paymentId, UNIT);
        return recordSessionReturnTx(tx, {
          paymentId,
          occurrenceId: occ(2),
          paise: UNIT,
          kind: "REFUND",
          sourceKey: marker,
          refundId: r.id,
        });
      }),
    ).toBe("recorded");
    expect((await row(paymentId, 2))?.returnedPaise).toBe(UNIT);
  });

  it("₹200 then ₹800 of session 2 accumulate to its ₹1,000; one more paisa is refused", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    expect(await refundSession(paymentId, occ(2), 20_000)).toBe("recorded");
    expect(await refundSession(paymentId, occ(2), 80_000)).toBe("recorded");
    expect(await refundSession(paymentId, occ(2), 1)).toBe("refused");
  });

  it("two doors race session 2 in concurrent transactions: one ₹1,000 is recorded, the other refused", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    const outcomes = await Promise.all([
      refundSession(paymentId, occ(2), UNIT, "occ:a"),
      refundSession(paymentId, occ(2), UNIT, "incident:b"),
    ]);
    expect(outcomes.sort()).toEqual(["recorded", "refused"]);
    expect((await row(paymentId, 2))?.returnedPaise).toBe(UNIT);
    // The refused door's refund rolled back with it.
    expect(await refundCount(paymentId)).toBe(1);
  });
});

describe("the indivisible price", () => {
  it("₹1,000 over 3 sessions: units of ₹333.33 and a ₹0.01 residue; the leave's ₹666.67 fills sessions 2, 3 and the residue", async () => {
    const { paymentId, occ } = await cardSeat(UNIT, 3);
    expect(await refundSession(paymentId, occ(3), 33_334)).toBe("refused");
    expect(
      await inTx((tx) =>
        closeSeatSessionsTx(tx, {
          paymentId,
          ordinals: [2, 3],
          paise: 66_667,
          sourceKey: `seat-leave:x:pay:${paymentId}`,
        }),
      ),
    ).toBe("recorded");
    const all = await rows(paymentId);
    expect(all.map((r) => [r.ordinal, r.unitPaise, r.returnedPaise])).toEqual([
      [0, 1, 1],
      [2, 33_333, 33_333],
      [3, 33_333, 33_333],
    ]);
    expect(all.every((r) => r.closedAt !== null)).toBe(true);
  });

  it("class end on a ₹1,000.01 seat pays floor(100,001 × 2 / 3) = ₹666.67 for two unplaced sessions and it fits", async () => {
    const { paymentId } = await cardSeat(100_001, 3);
    expect(
      await inTx((tx) =>
        closeSeatSessionsTx(tx, {
          paymentId,
          ordinals: [2, 3],
          paise: Math.floor((100_001 * 2) / 3),
          sourceKey: `class-end:x:pay:${paymentId}`,
        }),
      ),
    ).toBe("recorded");
    expect(
      (await rows(paymentId)).reduce((s, r) => s + r.returnedPaise, 0),
    ).toBe(66_667);
  });
});

/** Session 2's ₹1,000 refund recorded on its own row, then failed and given back; answers the refund row's id. */
async function failedSession2Refund(paymentId: string, occurrenceId: string) {
  const refundId = await inTx(async (tx) => {
    const r = await refundRow(tx, paymentId, UNIT);
    await recordSessionReturnTx(tx, {
      paymentId,
      occurrenceId,
      paise: UNIT,
      kind: "REFUND",
      sourceKey: `occ:${occurrenceId}:pay:${paymentId}`,
      refundId: r.id,
    });
    return r.id;
  });
  await inTx((tx) => giveBackSessionReturnsTx(tx, refundId));
  return refundId;
}

const overItems = (refundId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `${SESSION_RETURN_OVER_PREFIX}${refundId}` },
    select: { context: true },
  });

describe("a failed refund the gateway revives", () => {
  it("revived to PENDING after an incident took ₹600 of session 2: it holds the ₹400 left and tells nobody; paid later, it reports the ₹600 once", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    const refundId = await failedSession2Refund(paymentId, occ(2));
    expect(await refundSession(paymentId, occ(2), 60_000, "incident:c")).toBe(
      "recorded",
    );

    await inTx((tx) =>
      retakeSessionReturnsTx(tx, refundId, { settled: false }),
    );
    expect((await row(paymentId, 2))?.returnedPaise).toBe(UNIT);
    expect(await overItems(refundId)).toEqual([]);

    await inTx((tx) => retakeSessionReturnsTx(tx, refundId, { settled: true }));
    await inTx((tx) => retakeSessionReturnsTx(tx, refundId, { settled: true }));
    expect(await overItems(refundId)).toEqual([
      { context: expect.objectContaining({ overPaise: 60_000 }) },
    ]);
  });

  it("revived to PENDING, then failed again: the ₹400 it held goes back and nobody is told of money returned twice", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    const refundId = await failedSession2Refund(paymentId, occ(2));
    expect(await refundSession(paymentId, occ(2), 60_000, "incident:c")).toBe(
      "recorded",
    );

    await inTx((tx) =>
      retakeSessionReturnsTx(tx, refundId, { settled: false }),
    );
    await inTx((tx) => giveBackSessionReturnsTx(tx, refundId));
    expect((await row(paymentId, 2))?.returnedPaise).toBe(60_000);
    expect(await overItems(refundId)).toEqual([]);
  });
});

describe("failed refunds", () => {
  it("session 2's ₹1,000 fails: it is given back and another door may return it; a late success retakes what fits and reports the rest once", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    const refundId = await inTx(async (tx) => {
      const r = await refundRow(tx, paymentId, UNIT);
      await recordSessionReturnTx(tx, {
        paymentId,
        occurrenceId: occ(2),
        paise: UNIT,
        kind: "REFUND",
        sourceKey: `occ:${occ(2)}:pay:${paymentId}`,
        refundId: r.id,
      });
      return r.id;
    });
    await inTx((tx) => giveBackSessionReturnsTx(tx, refundId));
    expect((await row(paymentId, 2))?.returnedPaise).toBe(0);
    expect(await refundSession(paymentId, occ(2), 60_000, "incident:c")).toBe(
      "recorded",
    );
    await inTx((tx) => retakeSessionReturnsTx(tx, refundId, { settled: true }));
    expect((await row(paymentId, 2))?.returnedPaise).toBe(UNIT);
    const items = await prisma.systemEvent.findMany({
      where: { correlationId: `${SESSION_RETURN_OVER_PREFIX}${refundId}` },
      select: { context: true },
    });
    expect(items).toEqual([
      { context: expect.objectContaining({ overPaise: 60_000 }) },
    ]);
  });

  it("a refund that fails after the leave closed its session reopens exactly its ₹1,000 for a person's retry", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    const refundId = await inTx(async (tx) => {
      const r = await refundRow(tx, paymentId, UNIT);
      await recordSessionReturnTx(tx, {
        paymentId,
        occurrenceId: occ(2),
        paise: UNIT,
        kind: "REFUND",
        sourceKey: `occ:${occ(2)}:pay:${paymentId}`,
        refundId: r.id,
      });
      return r.id;
    });
    await inTx((tx) =>
      closeSeatSessionsTx(tx, {
        paymentId,
        ordinals: [2, 3],
        paise: UNIT,
        sourceKey: `seat-leave:x:pay:${paymentId}`,
      }),
    );
    await inTx((tx) => giveBackSessionReturnsTx(tx, refundId));
    expect(await refundSession(paymentId, occ(3), 1)).toBe("refused");
    expect(await refundSession(paymentId, occ(2), UNIT, "occ:retry")).toBe(
      "recorded",
    );
    expect(await refundSession(paymentId, occ(2), 1, "occ:more")).toBe(
      "refused",
    );
  });
});

describe("units follow the payment's amount", () => {
  it("₹3,000 organisation seat: carved, restored, session 2 refunded ₹1,000, carved again; session 3's ₹800 is paid and session 2 refuses more", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    await setAmount(paymentId, 240_000);
    await setAmount(paymentId, 3 * UNIT);
    expect(await refundSession(paymentId, occ(2), UNIT)).toBe("recorded");
    await setAmount(paymentId, 240_000);
    expect(await refundSession(paymentId, occ(3), 80_000)).toBe("recorded");
    expect(await row(paymentId, 2)).toMatchObject({
      unitPaise: UNIT,
      capPaise: UNIT,
      returnedPaise: UNIT,
    });
    expect(await row(paymentId, 3)).toMatchObject({
      unitPaise: 80_000,
      returnedPaise: 80_000,
    });
    expect(await refundSession(paymentId, occ(2), 1, "occ:more")).toBe(
      "refused",
    );
  });

  it("₹800 returned at unit ₹800, then the amount is restored to ₹3,000: ₹200 of session 2 becomes returnable", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    await setAmount(paymentId, 240_000);
    expect(await refundSession(paymentId, occ(2), 80_000)).toBe("recorded");
    await setAmount(paymentId, 3 * UNIT);
    expect(await refundSession(paymentId, occ(2), 20_001, "occ:b")).toBe(
      "refused",
    );
    expect(await refundSession(paymentId, occ(2), 20_000, "occ:c")).toBe(
      "recorded",
    );
  });

  it("a closed session given back its ₹1,000 keeps its cap across a carve: ₹800 while carved, ₹1,000 once restored", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    const refundId = await inTx(async (tx) => {
      const r = await refundRow(tx, paymentId, UNIT);
      await recordSessionReturnTx(tx, {
        paymentId,
        occurrenceId: occ(2),
        paise: UNIT,
        kind: "REFUND",
        sourceKey: `occ:${occ(2)}:pay:${paymentId}`,
        refundId: r.id,
      });
      return r.id;
    });
    // The leave closes sessions 2 and 3; session 2's refund then fails and gives back its ₹1,000.
    await inTx((tx) =>
      closeSeatSessionsTx(tx, {
        paymentId,
        ordinals: [2, 3],
        paise: UNIT,
        sourceKey: `seat-leave:x:pay:${paymentId}`,
      }),
    );
    await inTx((tx) => giveBackSessionReturnsTx(tx, refundId));

    await setAmount(paymentId, 240_000);
    expect(await refundSession(paymentId, occ(1), 10_000, "occ:one")).toBe(
      "recorded",
    );
    expect(await refundSession(paymentId, occ(2), UNIT, "occ:big")).toBe(
      "refused",
    );
    await setAmount(paymentId, 3 * UNIT);
    expect(await refundSession(paymentId, occ(2), UNIT, "occ:retry")).toBe(
      "recorded",
    );
  });

  it("a credit note lowers ₹3,000 to ₹1,500: session 2's room falls to ₹500", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    expect(await refundSession(paymentId, occ(3), 10_000)).toBe("recorded");
    await setAmount(paymentId, 150_000);
    expect(await refundSession(paymentId, occ(2), 50_001)).toBe("refused");
    expect(await refundSession(paymentId, occ(2), 50_000, "occ:b")).toBe(
      "recorded",
    );
  });

  it("a carve and a door race across the re-base: the door waits on the payment row and prices at the amount that committed", async () => {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const carve = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId}::uuid FOR UPDATE`;
        locked();
        await tx.payment.update({
          where: { id: paymentId },
          data: { amountPaise: BigInt(240_000) },
        });
        await tx.paymentLeg.updateMany({
          where: { paymentId },
          data: { amountPaise: BigInt(240_000) },
        });
        await held;
      },
      { timeout: 20_000 },
    );
    await lockTaken;
    const door = refundSession(paymentId, occ(2), UNIT);
    await new Promise((r) => setTimeout(r, 300));
    release();
    await carve;
    expect(await door).toBe("refused");
    expect(await refundSession(paymentId, occ(2), 80_000, "occ:b")).toBe(
      "recorded",
    );
  });
});

describe("the credit seat", () => {
  it("a ₹3,000 credit seat: one session's credit fills session 2; a second return of session 2 alone is refused; the release closes the rest whole", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, {
      price: 3 * UNIT,
      sessions: 3,
      delivered: 1,
    });
    const seat = await creditSeat(cls.appointmentId, 3 * UNIT, 3);
    const credit = (candidates: number[]) =>
      doorTx(async (tx) => {
        const r = await tx.refund.create({
          data: {
            paymentId: seat.paymentId,
            amountPaise: BigInt(0),
            status: "SUCCEEDED",
            refundId: `credits_${randomUUID()}`,
            paymentGateway: "RAZORPAY",
          },
          select: { id: true },
        });
        return returnSessionCreditsTx(tx, {
          paymentId: seat.paymentId,
          candidates,
          paise: UNIT,
          sourceKey: `ops:credits:${r.id}`,
          refundId: r.id,
        });
      });
    expect(await credit([2])).toBe("recorded");
    expect(await credit([2])).toBe("refused");
    expect(await refundCount(seat.paymentId)).toBe(1);
    expect(
      await inTx((tx) =>
        closeSeatSessionsTx(tx, {
          paymentId: seat.paymentId,
          ordinals: [2, 3],
          paise: null,
          sourceKey: `seat-leave:x:pay:${seat.paymentId}`,
        }),
      ),
    ).toBe("recorded");
    expect(
      (await rows(seat.paymentId)).map((r) => [r.ordinal, r.returnedPaise]),
    ).toEqual([
      [2, UNIT],
      [3, UNIT],
    ]);
  });
});

describe("the table's own guards", () => {
  /** A seat with session 2's row holding ₹1,000 of ₹1,000. */
  async function filledRow() {
    const { paymentId, occ } = await cardSeat(3 * UNIT, 3);
    await refundSession(paymentId, occ(2), UNIT);
    const r = await prisma.sessionReturn.findFirstOrThrow({
      where: { paymentId, ordinal: 2 },
      select: { id: true },
    });
    return { paymentId, id: r.id };
  }

  it("refuses a direct update past the cap", async () => {
    const { id } = await filledRow();
    await expect(
      prisma.$executeRaw`UPDATE "SessionReturn" SET "returnedPaise" = "returnedPaise" + 1 WHERE id = ${id}::uuid`,
    ).rejects.toThrow(/session_return_within_cap/);
  });

  it("refuses a change of the total with no entry, at commit", async () => {
    const { id } = await filledRow();
    await expect(
      prisma.$executeRaw`UPDATE "SessionReturn" SET "returnedPaise" = 0 WHERE id = ${id}::uuid`,
    ).rejects.toThrow(/entries sum to/);
  });

  it("refuses an entry that does not follow the total before it: +₹0.01 and −₹0.01 that each claim the row's ₹1,000", async () => {
    const { id } = await filledRow();
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`INSERT INTO "SessionReturnEntry" (id, "sessionReturnId", kind, "deltaPaise", "returnedTotalPaise", "sourceKey")
          VALUES (uuidv7(), ${id}::uuid, 'OWED_MARKER', 1, 100000, 'x')`;
        await tx.$executeRaw`INSERT INTO "SessionReturnEntry" (id, "sessionReturnId", kind, "deltaPaise", "returnedTotalPaise", "sourceKey", "refundId")
          VALUES (uuidv7(), ${id}::uuid, 'OWED_MARKER', -1, 100000, 'x', NULL)`;
      }),
    ).rejects.toThrow(/before it/);
  });

  it("refuses an entry whose total is not the row's", async () => {
    const { id } = await filledRow();
    await expect(
      prisma.$executeRaw`INSERT INTO "SessionReturnEntry" (id, "sessionReturnId", kind, "deltaPaise", "returnedTotalPaise", "sourceKey")
        VALUES (uuidv7(), ${id}::uuid, 'OWED_MARKER', 1, 1, 'x')`,
    ).rejects.toThrow(/the row holds/);
  });

  it("refuses an update or delete of an entry, and a delete of a row", async () => {
    const { id } = await filledRow();
    await expect(
      prisma.$executeRaw`UPDATE "SessionReturnEntry" SET "sourceKey" = 'y' WHERE "sessionReturnId" = ${id}::uuid`,
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.$executeRaw`DELETE FROM "SessionReturn" WHERE id = ${id}::uuid`,
    ).rejects.toThrow(/cannot be deleted/);
  });

  it("refuses a change of session number, a closed cap raised, and a row inserted already returned", async () => {
    const { paymentId, id } = await filledRow();
    await expect(
      prisma.$executeRaw`UPDATE "SessionReturn" SET "ordinal" = 3 WHERE id = ${id}::uuid`,
    ).rejects.toThrow(/session number/);
    await inTx((tx) =>
      closeSeatSessionsTx(tx, {
        paymentId,
        ordinals: [3],
        paise: 50_000,
        sourceKey: `seat-leave:x:pay:${paymentId}`,
      }),
    );
    await expect(
      prisma.$executeRaw`UPDATE "SessionReturn" SET "capPaise" = "unitPaise" WHERE "paymentId" = ${paymentId}::uuid AND "ordinal" = 3`,
    ).rejects.toThrow(/is closed/);
    await expect(
      prisma.$executeRaw`INSERT INTO "SessionReturn" (id, "paymentId", "appointmentId", "ordinal", "unitPaise", "capPaise", "returnedPaise", "updatedAt")
        SELECT uuidv7(), "paymentId", "appointmentId", 9, 10, 10, 10, now() FROM "SessionReturn" WHERE id = ${id}::uuid`,
    ).rejects.toThrow(/inserted with/);
  });
});
