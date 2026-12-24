/** A replayed ledger key with different lines rolls back the status move beside it; real Postgres, disposable CI database only. */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
  type PostLedgerTxnInput,
} from "../../lib/payments/ledger/post";
import { seedUser, waitForLockWaiters } from "./seed";

const AMOUNT_PAISE = 100_000;

async function seedPendingPayment(): Promise<string> {
  const { userId } = await seedUser();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(AMOUNT_PAISE),
      originalAmountPaise: BigInt(AMOUNT_PAISE),
      paymentMethod: "CARD",
      paymentIntent: `order_db_${randomUUID()}`,
      clientIdempotencyKey: randomUUID(),
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId,
      legs: { create: { source: "CARD", amountPaise: BigInt(AMOUNT_PAISE) } },
    },
    select: { id: true },
  });
  return payment.id;
}

/** Dr PLATFORM_FEE fee / Dr GST_PAYABLE (₹1,000 − fee) / Cr CASH ₹1,000 under one key. */
function journal(
  key: string,
  paymentId: string,
  feePaise: number,
): PostLedgerTxnInput {
  return {
    idempotencyKey: key,
    kind: "REFUND",
    paymentId,
    description: `Database tier replay ${feePaise}`,
    postings: [
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "DEBIT",
        amountPaise: feePaise,
      },
      {
        account: { kind: "GST_PAYABLE" },
        direction: "DEBIT",
        amountPaise: AMOUNT_PAISE - feePaise,
      },
      {
        account: { kind: "CASH" },
        direction: "CREDIT",
        amountPaise: AMOUNT_PAISE,
      },
    ],
  };
}

async function journalsFor(paymentId: string) {
  const rows = await prisma.ledgerTransaction.findMany({
    where: { paymentId },
    select: {
      entries: { select: { direction: true, amountPaise: true } },
    },
  });
  return rows.map((row) =>
    row.entries.map((e) => `${e.direction} ${Number(e.amountPaise)}`).sort(),
  );
}

async function statusOf(paymentId: string): Promise<string> {
  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { paymentStatus: true },
  });
  return row.paymentStatus;
}

it("an identical replay is a no-op and a different one rolls back the status compare-and-set beside it", async () => {
  const paymentId = await seedPendingPayment();
  const key = `dbtier-replay:${randomUUID()}`;

  const first = await postLedgerTxn(prisma, journal(key, paymentId, 80_000));
  const replay = await postLedgerTxn(prisma, journal(key, paymentId, 80_000));
  expect(first.created).toBe(true);
  expect(replay.created).toBe(false);
  expect(replay.transactionId).toBe(first.transactionId);

  let movedInTx = 0;
  const conflict = await prisma
    .$transaction(async (tx) => {
      const moved = await tx.payment.updateMany({
        where: { id: paymentId, paymentStatus: "PENDING" },
        data: { paymentStatus: "SUCCEEDED" },
      });
      movedInTx = moved.count;
      await postLedgerTxn(tx, journal(key, paymentId, 70_000));
    })
    .catch((e: unknown) => e);

  expect(movedInTx).toBe(1);

  expect(await statusOf(paymentId)).toBe("PENDING");
  expect(await journalsFor(paymentId)).toEqual([
    ["CREDIT 100000", "DEBIT 20000", "DEBIT 80000"],
  ]);
  expect(conflict).toBeInstanceOf(LedgerReplayConflictError);
});

it("a base-client poster that loses the unique race to different lines gets the typed conflict", async () => {
  const paymentId = await seedPendingPayment();
  const key = `dbtier-replay-race:${randomUUID()}`;

  let loser: Promise<unknown> | undefined;
  await prisma.$transaction(
    async (tx) => {
      await postLedgerTxn(tx, journal(key, paymentId, 80_000));
      // The loser reads no journal yet, then queues on the uncommitted key.
      loser = postLedgerTxn(prisma, journal(key, paymentId, 70_000)).catch(
        (e: unknown) => e,
      );
      await waitForLockWaiters(1);
    },
    { timeout: 20_000 },
  );

  expect(await loser).toBeInstanceOf(LedgerReplayConflictError);
  expect(await journalsFor(paymentId)).toEqual([
    ["CREDIT 100000", "DEBIT 20000", "DEBIT 80000"],
  ]);
});
