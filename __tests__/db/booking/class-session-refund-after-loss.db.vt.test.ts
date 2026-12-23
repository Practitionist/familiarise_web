/**
 * A class session's refund that settles after a lost dispute took the rest of the sale, on real Postgres through the
 * real refund writer and dispute handlers: a ₹7,000 card seat sold sessions 2 to 8, session 2 cancelled by the host.
 * Its ₹1,000 refund is sent, the bank then takes ₹6,500, and the refund settles: the cascade reverses only the ₹500
 * the sale had left, the other ₹500 is listed once as a late refund, and the make-up's own key gets nothing more:
 * the door refuses it as fully refunded, and the session check would refuse it too.
 */
import { beforeEach, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { refundDoor } from "./harness-edges.vt";
import {
  ADA_SOLD,
  classWithSession2Owed,
  makeUpAhead,
  paidSeat,
  UNIT,
} from "./harness-sold-seats.vt";

vi.mock("../../../lib/payments/index", () => ({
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
import { sessionKeyAlreadyReturned } from "../../../lib/booking/session-number-refunds";
import { DISPUTE_FIGURE_MISMATCH_PREFIX } from "../../../lib/payments/dispute-status";
import {
  handleDisputeCreated,
  handleDisputeUpdated,
  handleRefundCreated,
} from "../../../app/api/webhooks/utils";

type RefundWriter = (input: {
  paymentId: string;
  amountPaise: number;
  reason: string;
  initiatedByUserId: string | null;
  dedupeKey: string;
  keepSeat: boolean;
}) => Promise<{ amountRefundedPaise: number }>;

const writer = (await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund")) as {
  refundBookingPayment: RefundWriter;
};

beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

it("session 2's ₹1,000 refund settling after ₹6,500 was lost on the ₹7,000 seat reverses ₹500, lists ₹500 once, and the make-up's key gets nothing more", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
  const { paymentIntent } = await prisma.payment.update({
    where: { id: ada.paymentId },
    data: { gatewayPaymentId },
    select: { paymentIntent: true },
  });
  const makeUp = await makeUpAhead(cls);
  const keyOf = (occurrenceId: string) =>
    occurrenceRefundKey(occurrenceId, ada.paymentId);
  const refundSession = (occurrenceId: string) =>
    writer.refundBookingPayment({
      paymentId: ada.paymentId,
      amountPaise: UNIT,
      reason: "database tier",
      initiatedByUserId: null,
      dedupeKey: keyOf(occurrenceId),
      keepSeat: true,
    });

  // Session 2's refund is sent; the gateway has not settled it.
  await refundSession(cls.session2);
  const sent = await prisma.refund.findUniqueOrThrow({
    where: { dedupeKey: keyOf(cls.session2) },
    select: { refundId: true },
  });

  // The bank opens a ₹6,500 dispute and takes it all.
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    650_000,
    "INR",
    "goods_not_received",
    "open",
    Math.floor(Date.now() / 1000) + 5 * 24 * 3600,
    false,
    { phase: "chargeback", webhookEventId: `evt_dbtier_${randomUUID()}` },
  );
  await handleDisputeUpdated(
    disputeId,
    "lost",
    null,
    null,
    650_000,
    "chargeback",
    `evt_dbtier_${randomUUID()}`,
  );

  // The refund settles, delivered twice.
  for (let n = 0; n < 2; n++) {
    await handleRefundCreated(
      sent.refundId,
      paymentIntent,
      UNIT,
      "INR",
      "processed",
    );
  }

  const clamped = await prisma.systemEvent.findMany({
    where: {
      message: { startsWith: "REFUND_CASCADE_CLAMPED" },
      context: { path: ["paymentId"], equals: ada.paymentId },
    },
    select: { context: true },
  });
  const listed = await prisma.systemEvent.findMany({
    where: { correlationId: { startsWith: DISPUTE_FIGURE_MISMATCH_PREFIX } },
    select: { correlationId: true, context: true },
  });
  expect({
    reversed: clamped.map(
      (e) => (e.context as { reversedPaise: number }).reversedPaise,
    ),
    listed: listed
      .filter(
        (e) =>
          (e.context as { paymentId?: string }).paymentId === ada.paymentId,
      )
      .map((e) => ({
        correlationId: e.correlationId,
        takenTwicePaise: (e.context as { takenTwicePaise: number })
          .takenTwicePaise,
      })),
  }).toEqual({
    reversed: [50_000],
    listed: [
      {
        correlationId: `${DISPUTE_FIGURE_MISMATCH_PREFIX}${ada.paymentId}:${sent.refundId}`,
        takenTwicePaise: 50_000,
      },
    ],
  });

  // The make-up names the same session: its key is already returned, and its door is refused before that check,
  // because refunds and losses together already exceed the sale.
  expect(
    await sessionKeyAlreadyReturned(prisma, {
      paymentId: ada.paymentId,
      key: keyOf(makeUp.id),
      amountPaise: UNIT,
    }),
  ).toBe(true);
  await expect(refundSession(makeUp.id)).rejects.toMatchObject({
    code: "ALREADY_FULLY_REFUNDED",
  });
  const refunds = await prisma.refund.findMany({
    where: { paymentId: ada.paymentId },
    select: { dedupeKey: true, status: true, amountPaise: true },
  });
  expect(
    refunds.map((r) => ({
      dedupeKey: r.dedupeKey,
      status: r.status,
      amountPaise: Number(r.amountPaise),
    })),
  ).toEqual([
    { dedupeKey: keyOf(cls.session2), status: "SUCCEEDED", amountPaise: UNIT },
  ]);
});
