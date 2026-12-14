/**
 * A class session's money goes back once on every rail, on real Postgres through the real refund writer and two
 * pooled connections: the ₹8,000 class of 8 sessions, session 2 cancelled by the host and its make-up placed, and a
 * ₹7,000 seat sold sessions 2 to 8 (₹1,000 each).
 */
import "./harness-cancel-route";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { refundDoor } from "./harness-edges";
import { refundedPaise } from "./harness-refunds";
import { seedSeatBuyer } from "./harness-seats";
import {
  ADA_SOLD,
  classWithSession2Owed,
  daysAgo,
  makeUpAhead,
  UNIT,
  type Cls,
} from "./harness-sold-seats";

jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  // The gateway takes each refund and settles it later.
  createRefund: async (params: { amount: number }) => ({
    refundId: `rfnd_dbtier_${globalThis.crypto.randomUUID()}`,
    amount: params.amount,
    currency: "INR",
    status: "PENDING",
  }),
}));

import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { assertSessionRefundable } from "../../../lib/backoffice/refund-doors";
import { sessionNumberRefunded } from "../../../lib/booking/session-number-refunds";

type RefundWriter = (input: {
  paymentId: string;
  amountPaise: number;
  reason: string;
  initiatedByUserId: string | null;
  dedupeKey: string;
  keepSeat: boolean;
}) => Promise<{ amountRefundedPaise: number }>;

const writer = jest.requireActual(
  "../../../lib/payments/operations/booking-refund",
) as { refundBookingPayment: RefundWriter };

beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

/** A seat its learner's organisation paid from its wallet, bought `sold` sessions 8.5 days back. */
async function walletSeat(cls: Cls, amount: number, sold: number[]) {
  const buyer = await seedSeatBuyer();
  const org = await prisma.organization.create({
    data: { name: "Acme", slug: `db-tier-${randomUUID()}`, status: "ACTIVE" },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: "billing@acme.test",
      fundingSource: "WALLET",
      walletBalancePaise: BigInt(0),
    },
  });
  const joinedAt = daysAgo(8.5);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(amount),
      originalAmountPaise: BigInt(amount),
      paymentMethod: "NONE",
      paymentIntent: `org_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: cls.appointmentId,
      organizationId: org.id,
      billingAccountId: account.id,
      isMockPayment: true,
      createdAt: joinedAt,
      legs: { create: [{ source: "WALLET", amountPaise: BigInt(amount) }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      sessionsPurchased: sold.length,
      sessionsSold: sold,
      createdAt: joinedAt,
      holdStartedAt: joinedAt,
    },
  });
  return { paymentId: payment.id, billingAccountId: account.id };
}

it("on an organisation-wallet seat, the operator's refund of session 2 and the sweep's refund of its make-up race: one ₹1,000 goes back to the wallet, the other is refused", async () => {
  const cls = await classWithSession2Owed();
  const seat = await walletSeat(cls, 7 * UNIT, ADA_SOLD);
  const makeUp = await makeUpAhead(cls);
  const keyOf = (occurrenceId: string) =>
    occurrenceRefundKey(occurrenceId, seat.paymentId);

  // Both doors read before either reverses: the operator's door for the original, the sweep's read for the make-up.
  await assertSessionRefundable({
    paymentId: seat.paymentId,
    occurrenceId: cls.session2,
    dedupeKey: keyOf(cls.session2),
    amountPaise: UNIT,
  });
  expect(
    await sessionNumberRefunded(prisma, {
      appointmentId: cls.appointmentId,
      paymentId: seat.paymentId,
      ordinal: 2,
      exceptKey: keyOf(makeUp.id),
    }),
  ).toBe(false);

  // Then both reverse at once, each on its own pooled connection.
  const refund = (occurrenceId: string) =>
    writer.refundBookingPayment({
      paymentId: seat.paymentId,
      amountPaise: UNIT,
      reason: "database tier",
      initiatedByUserId: null,
      dedupeKey: keyOf(occurrenceId),
      keepSeat: true,
    });
  const results = await Promise.allSettled([
    refund(cls.session2),
    refund(makeUp.id),
  ]);

  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(await refundedPaise(seat.paymentId)).toBe(UNIT);
  const wallet = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: seat.billingAccountId },
    select: { walletBalancePaise: true },
  });
  expect(Number(wallet.walletBalancePaise)).toBe(UNIT);
});
