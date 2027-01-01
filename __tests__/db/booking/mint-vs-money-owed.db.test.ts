/**
 * A payout minted while a door owes booking A's money back and has not committed yet, on real Postgres and two
 * connections. One of the two wins: a mint that comes second leaves booking A's pay out, and a door that comes
 * second cancels the payout. Every mint (the weekly batch, "Get paid now", a transient failure's retry, an
 * organisation's batch) against every kind of door. Booking A's ₹1,200 and booking B's ₹2,400.
 */
// First: the payout doubles must be registered before any module below loads.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
import { mockRefundAnswers } from "./harness-guard-mocks";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma, { type Tx } from "../../../lib/prisma";
import { gate, seedHost, seedLearner, untilLockWaiter } from "./harness";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  deliverFailure,
  seedReadyEarning,
  seedReadyOrgShare,
  seedVerifiedAccount,
  send,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";
import { seedCompletedPayout } from "./harness-payouts";

/** Run once inside a transaction: the dispute's after its holds, the mint's before it links the pay it picked. */
const pause = vi.hoisted(() => ({
  dispute: null as null | (() => Promise<void>),
  mint: null as null | (() => Promise<void>),
}));
vi.mock("../../../lib/booking/dispute-freeze", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/dispute-freeze")
  >("../../../lib/booking/dispute-freeze");
  return {
    ...actual,
    freezePlanForDispute: async (
      ...a: Parameters<typeof actual.freezePlanForDispute>
    ) => {
      const run = pause.dispute;
      pause.dispute = null;
      await run?.();
      return actual.freezePlanForDispute(...a);
    },
  };
});
vi.mock("../../../lib/payments/payouts/clawback-recovery", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/clawback-recovery")
  >("../../../lib/payments/payouts/clawback-recovery");
  const paused =
    <A extends unknown[], R>(read: (...a: A) => Promise<R>) =>
    async (...a: A) => {
      const run = pause.mint;
      pause.mint = null;
      await run?.();
      return read(...a);
    };
  return {
    ...actual,
    outstandingClawbackPaise: paused(actual.outstandingClawbackPaise),
    recoverClawbackOnPayout: paused(actual.recoverClawbackOnPayout),
  };
});

import { handleDisputeCreated } from "../../../app/api/webhooks/utils";
import { withSerializableRetry } from "../../../lib/db/serializable-retry";
import {
  stampOwedOrHeld,
  stampRefundOwed,
  stampRefundsOwed,
} from "../../../lib/payments/operations/refund-owed";
import { createOrgPayoutBatch } from "../../../lib/payments/payouts/org-payout-service";
import {
  createInstantPayout,
  createPayoutBatch,
  mintTransientRetries,
} from "../../../lib/payments/payouts/payout-service";
import { stopPayoutsForRefundTx } from "../../../lib/payments/payouts/payment-hold";
import { holdPaymentForCase } from "../../../lib/support/case-holds";
import { seedOrgWithExpert } from "../enterprise/harness-org";

const { refundBookingPayment } = await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

openPayoutControlsForSuite();
payoutDoublesForSuite();
beforeEach(() => {
  pause.dispute = null;
  pause.mint = null;
  mockRefundAnswers.length = 0;
  // Before every payment seeded here, so none of them is practice money.
  vi.stubEnv("PAYMENTS_LIVE_FROM", "2026-12-31T00:00:00+05:30");
});
afterEach(() => vi.unstubAllEnvs());

const A = 120_000;
const B = 240_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Two bookings' pay ready for one payee, and the mint that would take both. */
interface Ready {
  a: string;
  mint: () => Promise<unknown>;
  /** What each booking's pay is in: its status and its live payout's status, if any. */
  pay: () => Promise<Record<"a" | "b", [string, string | null]>>;
}

/** An expert already paid once, so no gate holds the payout. */
async function trustedExpert() {
  const { expertProfileId } = await seedHost();
  const account = await seedVerifiedAccount(expertProfileId);
  await prisma.payoutAccount.update({
    where: { id: account.id },
    data: { createdAt: new Date(Date.now() - 30 * DAY_MS) },
  });
  await seedCompletedPayout(expertProfileId, A + B);
  const share = async (paise: number) =>
    seedReadyEarning(expertProfileId, (await seedLearner()).userId, paise);
  return { expertProfileId, a: await share(A), b: await share(B) };
}

const expertPay = async (id: string): Promise<[string, string | null]> => {
  const row = await prisma.expertEarnings.findUniqueOrThrow({
    where: { id },
    select: { status: true, payout: { select: { status: true } } },
  });
  return [row.status, row.payout?.status ?? null];
};

const expertReady =
  (mint: (expertProfileId: string) => Promise<unknown>) =>
  async (): Promise<Ready> => {
    const { expertProfileId, a, b } = await trustedExpert();
    return {
      a: a.paymentId,
      mint: () => mint(expertProfileId),
      pay: async () => ({ a: await expertPay(a.id), b: await expertPay(b.id) }),
    };
  };

/** Both bookings' payout failed at RazorpayX for a passing reason over an hour ago, so its retry is due. */
async function retryReady(): Promise<Ready> {
  const { expertProfileId, a, b } = await trustedExpert();
  const { batchId } = await createPayoutBatch([expertProfileId]);
  const { id } = await prisma.expertPayout.findFirstOrThrow({
    where: { batchId },
  });
  await deliverFailure(await send(id, razorpayX.createPayout), {
    code: "gateway_timeout",
    source: "gateway",
  });
  await prisma.expertPayout.update({
    where: { id },
    data: { failedAt: new Date(Date.now() - 61 * 60_000) },
  });
  return {
    a: a.paymentId,
    mint: () => mintTransientRetries({ limit: 5 }),
    pay: async () => ({ a: await expertPay(a.id), b: await expertPay(b.id) }),
  };
}

async function orgReady(): Promise<Ready> {
  const host = await seedHost();
  const { orgId } = await seedOrgWithExpert(host);
  await prisma.organizationPayoutAccount.create({
    data: {
      organizationId: orgId,
      accountHolderName: "Host org",
      accountNumberLast4: "4321",
      bankName: "Test Bank",
      ifscCode: "TEST0000001",
      razorpayFundAccountId: `fa_dbtier_${orgId}`,
      status: "VERIFIED",
      verifiedAt: new Date(Date.now() - 3 * DAY_MS),
    },
  });
  const share = (paise: number) =>
    seedReadyOrgShare(orgId, host.expertProfileId, paise);
  const [a, b] = [await share(A), await share(B)];
  const pay = async (id: string): Promise<[string, string | null]> => {
    const row = await prisma.organizationEarnings.findUniqueOrThrow({
      where: { id },
      select: { status: true, orgPayout: { select: { status: true } } },
    });
    return [row.status, row.orgPayout?.status ?? null];
  };
  return {
    a: a.paymentId,
    mint: () =>
      createOrgPayoutBatch(
        orgId,
        new Date(Date.now() - 90 * DAY_MS),
        new Date(Date.now() + DAY_MS),
      ),
    pay: async () => ({ a: await pay(a.id), b: await pay(b.id) }),
  };
}

type Park = () => Promise<void>;
/** A door that owes booking A's money back and parks, with everything written, before it commits. */
type Door = (paymentId: string, park: Park) => Promise<unknown>;

const marker = (paymentId: string) => ({
  paymentId,
  amountPaise: 50_000,
  key: `cancel:${paymentId}`,
  reason: "database tier",
});
const stamped =
  (
    stamp: (tx: Tx, paymentId: string) => Promise<unknown>,
    isolationLevel?: Prisma.TransactionIsolationLevel,
  ): Door =>
  (paymentId, park) =>
    withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          await stamp(tx, paymentId);
          await park();
        },
        { timeout: 25_000, maxWait: 10_000, isolationLevel },
      ),
    );
const { Serializable } = Prisma.TransactionIsolationLevel;

/** Each door, and how booking A's pay waits once it is out of a payout. */
const DOORS: [string, Door, string][] = [
  [
    "a refund falling due",
    stamped((tx, id) => stampRefundOwed(tx, marker(id))),
    "READY",
  ],
  [
    "a refund falling due in a serializable door",
    stamped((tx, id) => stampRefundOwed(tx, marker(id)), Serializable),
    "READY",
  ],
  [
    "a whole class's refunds falling due",
    stamped((tx, id) => stampRefundsOwed(tx, [marker(id)])),
    "READY",
  ],
  [
    "a second refund falling due as the first is cleared",
    stamped(async (tx, id) => {
      await stampRefundOwed(tx, { ...marker(id), key: `older:${id}` });
      await stampOwedOrHeld(tx, marker(id));
      await tx.payment.update({
        where: { id },
        data: { refundOwedKey: null, refundOwedPaise: null },
      });
    }),
    "HELD",
  ],
  [
    "a chargeback opening",
    async (paymentId, park) => {
      const gatewayPaymentId = `pay_dbtier_${paymentId}`;
      await prisma.payment.update({
        where: { id: paymentId },
        data: { gatewayPaymentId },
      });
      pause.dispute = park;
      await handleDisputeCreated(
        `disp_${randomUUID()}`,
        gatewayPaymentId,
        A,
        "INR",
        "fraud",
        "open",
        null,
        true,
      );
    },
    "HELD",
  ],
];

DOORS.push([
  "a staff hold being placed",
  stamped((tx, id) =>
    holdPaymentForCase(tx, {
      caseId: randomUUID(),
      paymentId: id,
      note: "database tier",
    }),
  ),
  "HELD",
]);

DOORS.push([
  "a refund by hand reserving its money",
  stamped(async (tx, paymentId) => {
    await stopPayoutsForRefundTx(tx, paymentId);
    await tx.refund.create({
      data: {
        paymentId,
        amountPaise: 50_000,
        status: "PENDING",
        paymentGateway: "RAZORPAY",
        refundId: `reserved_${paymentId}`,
      },
    });
  }, Serializable),
  "READY",
]);

/** A refund sent by hand that has read the payment before the mint and reserves its money after it. */
const HAND_REFUND: (typeof DOORS)[number] = [
  "a refund sent by hand",
  (paymentId, park) => {
    mockRefundAnswers.push({
      status: "PENDING",
      refundId: `rfnd_${paymentId}`,
    });
    return refundBookingPayment({
      paymentId,
      amountPaise: 50_000,
      reason: "database tier",
      assertInTx: async (tx) => {
        await tx.payment.findUnique({ where: { id: paymentId } });
        await park();
      },
    });
  },
  "READY",
];

const MINTS: [string, () => Promise<Ready>][] = [
  ["the weekly batch", expertReady((id) => createPayoutBatch([id]))],
  ["a transient failure's retry", retryReady],
  ["an organisation's batch", orgReady],
];

/** Runs `second` while `first` is parked, until it waits on a lock or finishes, then lets `first` commit. */
async function secondWhileFirstIsOpen(
  first: (park: Park) => Promise<unknown>,
  second: () => Promise<unknown>,
) {
  const open = gate();
  let done = false;
  const one = first(async () => {
    if (!done) await open.park();
  });
  await open.arrived;
  const two = second();
  await Promise.race([untilLockWaiter().catch(() => undefined), two]);
  done = true;
  open.open();
  await one;
  await two;
}

/** Booking A's pay is in no payout and waits; booking B's is in a payout still to send, or ready for the next one. */
async function expectOneWon(w: Ready, waits: string) {
  const { a, b } = await w.pay();
  expect(a).toEqual([waits, null]);
  expect([
    "READY in null",
    "BATCHED in PENDING",
    "BATCHED in APPROVED",
  ]).toContain(`${b[0]} in ${b[1]}`);
}

describe.each(MINTS)("%s", (_, ready) => {
  it.each([...DOORS, HAND_REFUND])(
    "minting while %s has not committed never keeps that booking's pay",
    async (_door, owes, waits) => {
      const w = await ready();

      await secondWhileFirstIsOpen((park) => owes(w.a, park), w.mint);

      await expectOneWon(w, waits);
    },
  );

  it.each([...DOORS, HAND_REFUND])(
    "not committed yet when %s starts never keeps that booking's pay",
    async (_door, owes, waits) => {
      const w = await ready();

      await secondWhileFirstIsOpen(
        (park) => {
          pause.mint = park;
          return w.mint();
        },
        () => owes(w.a, async () => undefined),
      );

      await expectOneWon(w, waits);
    },
  );
});

describe("Get paid now", () => {
  it.each(DOORS)(
    "asked while %s has not committed sends only the other booking's pay",
    async (_door, owes, waits) => {
      const w = await expertReady((id) => createInstantPayout(id))();

      await secondWhileFirstIsOpen((park) => owes(w.a, park), w.mint);

      expect(await w.pay()).toEqual({
        a: [waits, null],
        b: ["BATCHED", "PROCESSING"],
      });
      expect(razorpayX.createPayout).toHaveBeenCalledTimes(1);
      expect(razorpayX.createPayout.mock.calls[0][0].amount).toBeLessThan(
        B + 1,
      );
    },
  );
});
