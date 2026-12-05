/**
 * A released seat left to a person, and the held top-up rows of its own
 * sessions, read through the Refunds queue: an ₹8,000 class seat of eight
 * ₹1,000 sessions, two delivered, owes ₹6,000 in all. An operator who pays
 * every preset the queue offers on the payment, then sends what the seat's row
 * says is still undelivered, must not send more than that.
 */
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin, refundDoor } from "./harness-edges";
import { banLearner } from "./harness-ban";
import {
  classSeat,
  issue,
  refundedPaise,
  UNDELIVERED,
  UNIT,
  voidOwed,
} from "./harness-guard-races";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: async (params: { amount: number }) => ({
    refundId: `rfnd_dbtier_${globalThis.crypto.randomUUID()}`,
    amount: params.amount,
    currency: "INR",
    status: "SUCCEEDED" as const,
  }),
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/stream-client", () => ({
  ...jest.requireActual("../../../lib/stream-client"),
  isStreamConfigured: () => false,
}));
jest.mock("../../../lib/stream/event-channel-service", () => ({
  ...jest.requireActual("../../../lib/stream/event-channel-service"),
  removeUsersFromEventChannel: jest.fn(async () => ({ failedUserIds: [] })),
}));

import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";

const writer = jest.requireActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

/** The sweep's grace has passed for the payment's marker, and the sweep runs. */
async function sweepNow(paymentId: string) {
  await prisma.payment.updateMany({
    where: { id: paymentId, refundOwedKey: { not: null } },
    data: { refundOwedAt: new Date(Date.now() - 20 * 60_000) },
  });
  await retryAutoRefunds({ limit: 50 });
}

/** The Refunds queue's rows on the payment. */
const queueRows = async (paymentId: string) =>
  (await readRefundNeedsHuman()).filter((row) => row.paymentId === paymentId);

/** In paise: what a person reads off a parked seat's row as undelivered, and as refunded so far. */
function seatRowFigures(message: string) {
  const paise = (rupees: string) => Math.round(Number(rupees) * 100);
  const facts =
    /Refunded so far: (.*?)\. Undelivered when released: ₹([\d.]+)\./.exec(
      message,
    );
  if (!facts) throw new Error(`not a parked seat's row: ${message}`);
  const refunded = [...facts[1].matchAll(/₹([\d.]+) under/g)].map((m) =>
    paise(m[1]),
  );
  return { undeliveredPaise: paise(facts[2]), refundedSoFar: refunded };
}

describe("a released seat parked for a person while a held top-up of its own sessions keeps its preset", () => {
  it("session 3's ₹1,000 sent, session 4's ₹1,000 held, ₹300 by hand with no record, then a ban: paying the ₹700 preset and then what the seat's row leaves sends ₹6,700, where ₹6,000 is owed", async () => {
    const { cls, userId, paymentId } = await classSeat();
    await voidOwed(cls.occurrenceIds[2], paymentId, 16);
    await voidOwed(cls.occurrenceIds[3], paymentId, 15);
    await sweepNow(paymentId);
    expect((await issue({ paymentId, amountPaise: 30_000 })).status).toBe(200);
    expect(
      (await queueRows(paymentId)).map((row) =>
        "amountPaise" in row ? row.amountPaise : null,
      ),
    ).toEqual([UNIT - 30_000]);

    expect((await banLearner(userId)).failures).toEqual([]);
    await sweepNow(paymentId);
    expect(await refundedPaise(paymentId)).toBe(UNIT + 30_000);

    // The operator pays every preset the queue offers on the payment.
    const presetsPaid: number[] = [];
    for (const row of await queueRows(paymentId)) {
      if (!("amountPaise" in row) || row.amountPaise === null) continue;
      expect(
        (
          await issue({
            paymentId,
            amountPaise: row.amountPaise,
            ...(row.holdRef ? { paysTopUp: row.holdRef } : {}),
          })
        ).status,
      ).toBe(200);
      presetsPaid.push(row.amountPaise);
    }
    // Then sizes the seat from its row: undelivered less what it lists as refunded so far.
    const seatRow = (await queueRows(paymentId)).find(
      (row) => row.kind === "seat-share-unrecorded",
    );
    if (!seatRow) throw new Error("the parked seat has no row");
    const figures = seatRowFigures(seatRow.message);
    const seatRowSends =
      figures.undeliveredPaise -
      figures.refundedSoFar.reduce((sum, paise) => sum + paise, 0);
    if (seatRowSends > 0) {
      expect(
        (await issue({ paymentId, amountPaise: seatRowSends })).status,
      ).toBe(200);
    }

    expect({
      refundedInAllPaise: await refundedPaise(paymentId),
      presetsPaid,
      seatRow: { ...figures, sends: seatRowSends },
    }).toEqual({
      refundedInAllPaise: UNDELIVERED,
      presetsPaid: expect.anything(),
      seatRow: expect.anything(),
    });
  });
});
