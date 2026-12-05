/**
 * A hand refund with no record of what it paid for, failed when a ban releases
 * the seat, that the gateway later reports processed: an ₹8,000 class seat of
 * eight ₹1,000 sessions, two delivered, owes ₹6,000 in all. The ban could not
 * count the failed refund, so once it succeeds a person must be asked.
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
} from "./harness-guard-races";

/** What the gateway answers the next refund it is asked for; SUCCEEDED once the queue is empty. */
const mockGatewayAnswers: { status: "FAILED"; refundId: string }[] = [];

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: async (params: { amount: number }) => {
    const answer = mockGatewayAnswers.shift();
    return {
      refundId:
        answer?.refundId ?? `rfnd_dbtier_${globalThis.crypto.randomUUID()}`,
      amount: params.amount,
      currency: "INR",
      status: answer?.status ?? ("SUCCEEDED" as const),
    };
  },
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
import { handleRefundCreated } from "../../../app/api/webhooks/utils";

const writer = jest.requireActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

/** Owed-refund drives that fail before reaching the gateway, so the marker stays stamped. */
const failingDrives = { left: 0 };

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
beforeEach(() => {
  mockGatewayAnswers.length = 0;
  failingDrives.left = 0;
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    async (input: Parameters<typeof writer.refundBookingPayment>[0]) => {
      if (input.owedMarker && failingDrives.left > 0) {
        failingDrives.left -= 1;
        throw new Error("gateway unavailable");
      }
      return writer.refundBookingPayment(input);
    },
  );
});

/** A ₹1,000 hand refund the gateway declines; answers its gateway id. */
async function declinedHandRefund(paymentId: string) {
  const refundId = `rfnd_late_${globalThis.crypto.randomUUID()}`;
  mockGatewayAnswers.push({ status: "FAILED", refundId });
  expect((await issue({ paymentId, amountPaise: UNIT })).status).not.toBe(200);
  const row = await prisma.refund.findUniqueOrThrow({
    where: { refundId },
    select: { status: true },
  });
  expect(row.status).toBe("FAILED");
  return refundId;
}

/** The gateway's webhook reports the declined refund processed after all. */
async function gatewayReportsProcessed(paymentId: string, refundId: string) {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { paymentIntent: true },
  });
  await handleRefundCreated(
    refundId,
    payment.paymentIntent,
    UNIT,
    "INR",
    "processed",
  );
}

/** What the payment's refunds came to, and whether the Refunds queue asks a person about it. */
const outcome = async (paymentId: string) => ({
  refundedInAllPaise: await refundedPaise(paymentId),
  aPersonIsAsked: (await readRefundNeedsHuman()).some(
    (row) => row.paymentId === paymentId,
  ),
});

describe("a hand refund failed at the ban that the gateway later reports processed", () => {
  it("the ban's ₹6,000 sent, then the ₹1,000 succeeds: ₹7,000 in all, where ₹6,000 is owed, and a person must be asked", async () => {
    const { userId, paymentId } = await classSeat();
    const late = await declinedHandRefund(paymentId);
    expect((await banLearner(userId)).failures).toEqual([]);
    expect(await refundedPaise(paymentId)).toBe(UNDELIVERED);

    await gatewayReportsProcessed(paymentId, late);

    expect(await outcome(paymentId)).toEqual({
      refundedInAllPaise: UNDELIVERED + UNIT,
      aPersonIsAsked: true,
    });
  });

  it("the ban's ₹6,000 stamped and not yet sent, then the ₹1,000 succeeds: a person must be asked before ₹6,000 more goes", async () => {
    const { userId, paymentId } = await classSeat();
    const late = await declinedHandRefund(paymentId);
    failingDrives.left = 1;
    await banLearner(userId);
    expect(await refundedPaise(paymentId)).toBe(0);

    await gatewayReportsProcessed(paymentId, late);

    expect({
      ...(await outcome(paymentId)),
      stillStampedPaise: Number(
        (
          await prisma.payment.findUniqueOrThrow({
            where: { id: paymentId },
            select: { refundOwedPaise: true },
          })
        ).refundOwedPaise,
      ),
    }).toEqual({
      refundedInAllPaise: UNIT,
      aPersonIsAsked: true,
      stillStampedPaise: expect.anything(),
    });
  });
});
