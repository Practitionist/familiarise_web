/**
 * The hold a refund left to a person keeps, when its answer and a new item meet
 * on one payment: real Postgres, two open transactions, one paused before it
 * commits while the other waits on it.
 */
import { expect, it } from "vitest";
import "./harness-guard-mocks.vt";
import { randomUUID } from "node:crypto";
import prisma, { type Tx } from "../../../lib/prisma";
import { closeUnrecordedShareNothingOwed } from "../../../lib/backoffice/unrecorded-share";
import {
  recordSeatShareRowsTx,
  seatShareRowKey,
} from "../../../lib/payments/operations/seat-share-row";
import { holdForPersonsAnswer } from "../../../lib/payments/payouts/payment-hold";
import { opsAdmin } from "./harness-edges.vt";
import { untilLockWaiter } from "./harness";
import { classSeat, realWriterEachTest } from "./harness-guard-races.vt";

await realWriterEachTest();

const TX = { timeout: 25_000, maxWait: 10_000 };

/** Runs `first`, starts `second` once it has written, and commits `first` only when `second` waits on it. */
async function firstCommitsWhileSecondWaits(
  first: (tx: Tx) => Promise<unknown>,
  second: (tx: Tx) => Promise<unknown>,
) {
  let written!: () => void;
  const hasWritten = new Promise<void>((resolve) => (written = resolve));
  let commit!: () => void;
  const mayCommit = new Promise<void>((resolve) => (commit = resolve));
  const one = prisma.$transaction(async (tx) => {
    await first(tx);
    written();
    await mayCommit;
  }, TX);
  await hasWritten;
  const two = prisma.$transaction(second, TX);
  const settled = Promise.allSettled([one, two]);
  await untilLockWaiter();
  commit();
  return settled;
}

const park = (paymentId: string) => (tx: Tx) =>
  recordSeatShareRowsTx(tx, [
    {
      row: {
        paymentId,
        appointmentId: null,
        cause: "database tier",
        undeliveredPaise: 100_000,
        bankFigurePaise: 0,
        balancePaise: 800_000,
        returnedPaise: 0,
        deliveredOccurrenceIds: [],
      },
      refunds: [],
    },
  ]);

const rowOf = (paymentId: string) =>
  prisma.systemEvent.findFirstOrThrow({
    where: { correlationId: seatShareRowKey(paymentId) },
    select: { id: true },
  });

const closing = (rowId: string, paymentId: string) => (tx: Tx) =>
  closeUnrecordedShareNothingOwed(tx, {
    rowId,
    paymentId,
    initiatedByUserId: opsAdmin.id,
    reason: "nothing owed",
  });

/** The earning's status, and how many holds are active on it. */
const heldState = async (paymentId: string) => {
  const { status, holds } = await prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId },
    select: { status: true, holds: { where: { releasedAt: null } } },
  });
  return [status, holds.length];
};

it("a new row written while the old one is being closed keeps the earning held", async () => {
  const { paymentId } = await classSeat();
  await prisma.$transaction(park(paymentId));
  const old = await rowOf(paymentId);

  const [closed, parked] = await firstCommitsWhileSecondWaits(
    closing(old.id, paymentId),
    park(paymentId),
  );

  expect([closed.status, parked.status]).toEqual(["fulfilled", "fulfilled"]);
  expect((await rowOf(paymentId)).id).not.toBe(old.id);
  expect(await heldState(paymentId)).toEqual(["HELD", 1]);
});

it("a close of a row another door is replacing is refused, and the earning stays held", async () => {
  const { paymentId } = await classSeat();
  await prisma.$transaction(park(paymentId));
  const old = await rowOf(paymentId);

  const [parked, closed] = await firstCommitsWhileSecondWaits(
    park(paymentId),
    closing(old.id, paymentId),
  );

  expect(parked.status).toBe("fulfilled");
  expect(closed).toMatchObject({ reason: { code: "ROW_NOT_FOUND" } });
  expect(await heldState(paymentId)).toEqual(["HELD", 1]);
});

it("an earning a payout batch takes while the hold is placed comes back out and is held", async () => {
  const { paymentId, host } = await classSeat();
  await prisma.expertEarnings.updateMany({
    where: { paymentId },
    data: { status: "READY" },
  });
  const payoutId = randomUUID();

  await firstCommitsWhileSecondWaits(
    async (tx) => {
      await tx.expertPayout.create({
        data: {
          id: payoutId,
          expertProfileId: host.expertProfileId,
          provider: "RAZORPAY",
          amountPaise: BigInt(640_000),
          status: "PENDING",
          method: "BANK_TRANSFER",
          idempotencyKey: `dbtier-payout:${payoutId}`,
        },
      });
      await tx.expertEarnings.updateMany({
        where: { paymentId },
        data: { status: "BATCHED", payoutId },
      });
    },
    (tx) =>
      holdForPersonsAnswer(tx, [
        { paymentId, sourceRef: `dbtier:${paymentId}`, note: "database tier" },
      ]),
  );

  expect(await heldState(paymentId)).toEqual(["HELD", 1]);
  expect(
    await prisma.expertPayout.findUniqueOrThrow({
      where: { id: payoutId },
      select: { status: true },
    }),
  ).toEqual({ status: "CANCELLED" });
});
