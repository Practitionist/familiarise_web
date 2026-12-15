/**
 * Two doors refunding one class session at once, on real Postgres through the real refund writer and two pooled
 * connections: the ₹8,000 class of 8 sessions, session 2 cancelled by the host and its make-up placed, and Ada's
 * ₹7,000 seat sold sessions 2 to 8 (₹1,000 each). The operator refunds session 2 under the original's key while
 * the sweep refunds it under the make-up's key; both doors' own checks pass before either reserves.
 */
import "./harness-cancel-route";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { refundDoor } from "./harness-edges";
import { refundedPaise } from "./harness-refunds";
import {
  ADA_SOLD,
  classWithSession2Owed,
  makeUpAhead,
  paidSeat,
  UNIT,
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
import { stampRefundOwed } from "../../../lib/payments/operations/refund-owed";

type RefundWriter = (input: {
  sessionReturn: { kind: "session"; occurrenceId: string };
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

it("the operator's refund of session 2 and the sweep's refund of its make-up race: one ₹1,000 is reserved, the other is refused", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const makeUp = await makeUpAhead(cls);
  const keyOf = (occurrenceId: string) =>
    occurrenceRefundKey(occurrenceId, ada.paymentId);

  // Both doors read before either reserves: the operator's door for the original, the sweep's read for the make-up.
  await assertSessionRefundable({
    paymentId: ada.paymentId,
    occurrenceId: cls.session2,
    dedupeKey: keyOf(cls.session2),
    amountPaise: UNIT,
  });
  expect(
    await sessionNumberRefunded(prisma, {
      appointmentId: cls.appointmentId,
      paymentId: ada.paymentId,
      ordinal: 2,
      exceptKey: keyOf(makeUp.id),
    }),
  ).toBe(false);

  // Then both reserve at once, each on its own pooled connection.
  const refund = (occurrenceId: string) =>
    writer.refundBookingPayment({
      sessionReturn: { kind: "session", occurrenceId },
      paymentId: ada.paymentId,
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
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: {
      code: "SESSION_ALREADY_REFUNDED",
      message: "This session can no longer be refunded.",
    },
  });
  expect(await refundedPaise(ada.paymentId)).toBe(UNIT);
});

it("an owed marker for the make-up is refused once session 2's refund is reserved under the original's key", async () => {
  const cls = await classWithSession2Owed();
  const ada = await paidSeat(cls, 7 * UNIT, ADA_SOLD);
  const makeUp = await makeUpAhead(cls);
  await writer.refundBookingPayment({
    sessionReturn: { kind: "session", occurrenceId: cls.session2 },
    paymentId: ada.paymentId,
    amountPaise: UNIT,
    reason: "database tier",
    initiatedByUserId: null,
    dedupeKey: occurrenceRefundKey(cls.session2, ada.paymentId),
    keepSeat: true,
  });

  await expect(
    prisma.$transaction((tx) =>
      stampRefundOwed(tx, {
        paymentId: ada.paymentId,
        amountPaise: UNIT,
        key: occurrenceRefundKey(makeUp.id, ada.paymentId),
        reason: "database tier",
      }),
    ),
  ).rejects.toMatchObject({ code: "SESSION_ALREADY_REFUNDED" });
  const marker = await prisma.payment.findUniqueOrThrow({
    where: { id: ada.paymentId },
    select: { refundOwedKey: true },
  });
  expect(marker.refundOwedKey).toBeNull();
});
