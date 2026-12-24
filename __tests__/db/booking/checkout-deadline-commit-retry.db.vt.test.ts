/**
 * On a rail that mints no order first, each Serializable retry of the commit
 * re-checks the request deadline. It only runs after Postgres rolled the
 * earlier attempt back, so a stop there leaves nothing that attempt wrote.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { commitWrites } from "./harness-edges.vt";
import {
  liveSeatCount,
  seatCheckoutInput,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";

vi.mock("../../../lib/payments/checkout/commit/payment-row", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).conflictingPaymentRowMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).renderedEmailMock(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import { CheckoutDeadlineError } from "../../../lib/payments/checkout/request-deadline";

it("a free seat whose retried commit meets the deadline keeps nothing its rolled-back attempt wrote", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 0 });
  const buyer = await seedSeatBuyer();
  const key = `free-seat-${randomUUID()}`;
  // The first attempt writes its payment row, then loses a write conflict; the deadline passes during its backoff.
  commitWrites.conflictFirst = true;
  const deadline = Object.assign(() => commitWrites.written.length > 0, {
    checksUntil: Date.now() + 60_000,
    until: Date.now() + 60_000,
  });

  await expect(
    handleCheckout(
      seatCheckoutInput(webinar, key),
      buyer.userId,
      false,
      {},
      deadline,
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(commitWrites.written).toHaveLength(1);
  expect(
    await prisma.payment.count({
      where: {
        OR: [{ id: commitWrites.written[0] }, { userId: buyer.userId }],
      },
    }),
  ).toBe(0);
  expect(
    await prisma.appointmentParticipant.count({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
    }),
  ).toBe(0);
  expect(await liveSeatCount(webinar.appointmentId)).toBe(0);

  // The same key's retry books the seat once.
  await handleCheckout(seatCheckoutInput(webinar, key), buyer.userId);

  const payments = await prisma.payment.findMany({
    where: { userId: buyer.userId },
    select: { paymentStatus: true, clientIdempotencyKey: true },
  });
  expect(payments).toEqual([
    { paymentStatus: "SUCCEEDED", clientIdempotencyKey: key },
  ]);
  expect(await liveSeatCount(webinar.appointmentId)).toBe(1);
});
