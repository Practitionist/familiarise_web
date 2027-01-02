/**
 * A class seat an organisation paid for is sized by the same share as a card seat, and its money goes back to
 * the organisation's rail: the ₹8,000 class of 8 sessions (₹1,000 each), 2 held, the rest a day or more away.
 * The learner's leave and the host's removal, through the real participant DELETE and the real refund writer.
 */
import { beforeEach, expect, it, vi } from "vitest";
import "./harness-seat-leave-route";
import { randomUUID } from "node:crypto";
import type { FundingSource, PaymentLegSource } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay } from "./harness-class-series";
import { refundDoor } from "./harness-edges";
import { refundedPaise } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  asHost,
  atClock,
  leaveSeat,
  seatPaidWith,
  sendSeatDelete,
  startOf,
  type SeatRef,
} from "./harness-seat-leave-route";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);

const writer = await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

type Returned = Awaited<ReturnType<typeof returnedToRail>>;

/** Each rail and where its ₹6,000 lands: the wallet's balance, or a reversal taken off the month's accrual. */
const RAILS: [string, FundingSource, PaymentLegSource, Returned][] = [
  [
    "wallet",
    "WALLET",
    "WALLET",
    { wallet: 600_000, legs: [{ source: "WALLET", paise: 800_000 }] },
  ],
  [
    "invoice",
    "INVOICE",
    "INVOICE_ACCRUAL",
    {
      wallet: 0,
      legs: [
        { source: "INVOICE_ACCRUAL", paise: 800_000 },
        { source: "INVOICE_ACCRUAL_REVERSAL", paise: -600_000 },
      ],
    },
  ],
];

/** The class with 2 sessions held, and a seat for all 8 the organisation paid on `funding`, session 3 a day and more away. */
async function orgSeat(
  intent: string,
  funding: FundingSource,
  leg: PaymentLegSource,
) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: 800_000,
    sessions: 8,
    delivered: 2,
  });
  const org = await prisma.organization.create({
    data: { name: "Acme", slug: `db-tier-${randomUUID()}`, status: "ACTIVE" },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: "billing@acme.test",
      fundingSource: funding,
      walletBalancePaise: BigInt(0),
    },
  });
  const paid = await seatPaidWith(cls.appointmentId, {
    amount: 800_000,
    originalAmount: 800_000,
    paymentIntent: `org_${intent}_dbtier_${randomUUID()}`,
    sessionsPurchased: 8,
  });
  await prisma.payment.update({
    where: { id: paid.paymentId },
    data: {
      paymentMethod: "NONE",
      organizationId: org.id,
      billingAccountId: account.id,
      legs: {
        deleteMany: {},
        create: [{ source: leg, amountPaise: BigInt(800_000) }],
      },
    },
  });
  atClock((await startOf(cls.occurrenceIds[2])).getTime() - 30 * HOUR_MS);
  const seat: SeatRef = {
    kind: "class",
    eventId: cls.classId,
    userId: paid.userId,
  };
  return { host, seat, paymentId: paid.paymentId, accountId: account.id };
}

/** What the organisation's rail got back: the wallet's balance and the refund legs written against the payment. */
async function returnedToRail(paymentId: string, accountId: string) {
  const [account, legs] = await Promise.all([
    prisma.billingAccount.findUniqueOrThrow({
      where: { id: accountId },
      select: { walletBalancePaise: true },
    }),
    prisma.paymentLeg.findMany({
      where: { paymentId },
      select: { source: true, amountPaise: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  return {
    wallet: Number(account.walletBalancePaise),
    legs: legs.map((l) => ({ source: l.source, paise: Number(l.amountPaise) })),
  };
}

it.each(RAILS)(
  "%s seat: the learner leaves after 2 of 8 sessions and ₹6,000 goes back to the organisation",
  async (intent, funding, leg, returned) => {
    const f = await orgSeat(intent, funding, leg);

    const shown = await shownSeatTerms(f.seat);
    expect(shown.expectedRefundPaise).toBe(600_000);
    expect((await leaveSeat(f.seat, shown)).status).toBe(200);

    expect(await refundedPaise(f.paymentId)).toBe(600_000);
    expect(await returnedToRail(f.paymentId, f.accountId)).toEqual(returned);
  },
);

it.each(RAILS)(
  "%s seat: the host removes the learner after 2 of 8 sessions and ₹6,000 goes back to the organisation",
  async (intent, funding, leg, returned) => {
    const f = await orgSeat(intent, funding, leg);

    expect((await sendSeatDelete(asHost(f.host), f.seat)).status).toBe(200);

    expect(await refundedPaise(f.paymentId)).toBe(600_000);
    expect(await returnedToRail(f.paymentId, f.accountId)).toEqual(returned);
  },
);
