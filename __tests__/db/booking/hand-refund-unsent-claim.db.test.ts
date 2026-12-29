/**
 * A refund sent by hand on one booking while its payout is approved or prepared and not sent, on real Postgres and
 * both payout rails. The refund stops the payout as it is reserved: nothing goes to the bank, the other booking's pay
 * goes with the next payout, and the payout never fails as short. The refund's own cascade takes the shares; one the
 * gateway refuses makes them payable again. Every way the money goes back: a card, a wallet, credit, and a refund our
 * team made in the Razorpay dashboard. Booking A's ₹1,200 and booking B's ₹2,400 in one ₹3,600 payout.
 */
// First: the payout doubles must be registered before any module below loads.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
import { mockRefundAnswers } from "./harness-guard-mocks";
vi.mock("../../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks")>(
      "./harness-payout-mocks",
    )
  ).sendStartMock(),
);
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { coverWithGoodwill } from "../../../lib/payments/operations/goodwill-cost";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  payoutDoublesForSuite,
  razorpayX,
  sendStart,
} from "./harness-payout-mocks";
import { payFromWallet } from "./harness-outage-plan";
import {
  A,
  B,
  expertClaim,
  orgClaim,
  type Claim,
} from "./harness-unsent-claim";

const { refundBookingPayment } = await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

openPayoutControlsForSuite();
payoutDoublesForSuite();
beforeEach(() => {
  sendStart.before = null;
  mockRefundAnswers.length = 0;
  vi.stubEnv("ENABLE_LIVE_PAYOUTS", "true");
});

/** What a seeded booking's buyer paid: its payee's share and a quarter more. */
const PAID = A + A / 4;

const refundA = ({ a }: Claim, amountPaise?: number) =>
  refundBookingPayment({
    paymentId: a,
    amountPaise,
    reason: "database tier",
    settlesOwedByHand: true,
  });
/** Half of booking A's money goes back, so half of its share does. */
const refundHalf = (claim: Claim) => refundA(claim, PAID / 2);

/** Prepares the payout and runs `door` before its request to the bank starts. */
async function preparedWhen(claim: Claim, door: () => Promise<unknown>) {
  sendStart.before = async () => {
    expect(await claim.staged()).toBe(true);
    await door();
  };
  await claim.send();
  expect(razorpayX.createPayout).not.toHaveBeenCalled();
  await claim.undone();
}

describe.each([
  { payee: "an expert's", claimed: expertClaim },
  { payee: "an organisation's", claimed: orgClaim },
])("$payee payout of two bookings", ({ claimed }) => {
  it("prepared when the refund goes through: the next payout pays what the refund left", async () => {
    const claim = await claimed();
    await preparedWhen(claim, () => refundHalf(claim));

    const next = await claim.next();
    expect(next.coversPaise).toBe(A / 2 + B);
    expect(await claim.shares()).toEqual({
      a: ["BATCHED", next.id],
      b: ["BATCHED", next.id],
    });
  });

  it("only approved when the refund goes through: it is cancelled, never failed as short", async () => {
    const claim = await claimed();
    await refundHalf(claim);
    await claim.undone();
    expect((await claim.next()).coversPaise).toBe(A / 2 + B);
  });

  it("prepared when the refund is still pending at the gateway: that booking waits for its answer", async () => {
    const claim = await claimed();
    mockRefundAnswers.push({ status: "PENDING", refundId: `rfnd_${claim.a}` });
    await preparedWhen(claim, () => refundHalf(claim));

    const next = await claim.next();
    expect(next.coversPaise).toBe(B);
    expect(await claim.shares()).toEqual({
      a: ["READY", null],
      b: ["BATCHED", next.id],
    });
  });

  it("prepared when the gateway declines the refund: both bookings are payable again", async () => {
    const claim = await claimed();
    mockRefundAnswers.push({ status: "FAILED", refundId: `rfnd_${claim.a}` });
    await preparedWhen(claim, () =>
      expect(refundHalf(claim)).rejects.toMatchObject({
        code: "GATEWAY_REFUND_DECLINED",
      }),
    );
    expect((await claim.next()).coversPaise).toBe(A + B);
  });

  it("prepared when a wallet booking is refunded: the same", async () => {
    const claim = await claimed();
    await payFromWallet({ paymentId: claim.a }, PAID);
    await preparedWhen(claim, () => refundHalf(claim));
    expect((await claim.next()).coversPaise).toBe(A / 2 + B);
  });

  it("prepared when a booking paid in full by a discount is returned: its share is gone", async () => {
    const claim = await claimed();
    await prisma.$transaction([
      prisma.paymentLeg.deleteMany({ where: { paymentId: claim.a } }),
      prisma.payment.update({
        where: { id: claim.a },
        data: {
          amountPaise: BigInt(0),
          paymentIntent: `free_dbtier_${randomUUID()}`,
        },
      }),
    ]);
    await preparedWhen(claim, () => refundA(claim));
    expect((await claim.next()).coversPaise).toBe(B);
    expect((await claim.shares()).a).toEqual(["REFUNDED", null]);
  });

  it("prepared when our team refunded it in the Razorpay dashboard: the same", async () => {
    const claim = await claimed();
    const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
      where: { id: claim.a },
    });
    await preparedWhen(claim, () =>
      handleRefundCreated(
        `rfnd_${randomUUID()}`,
        paymentIntent,
        PAID / 2,
        "INR",
        "processed",
      ),
    );
    expect((await claim.next()).coversPaise).toBe(A / 2 + B);
  });

  it("prepared when goodwill given earlier pays what a session owes: the share it takes leaves the payout", async () => {
    const claim = await claimed();
    await prisma.refund.create({
      data: {
        paymentId: claim.a,
        amountPaise: BigInt(PAID / 2),
        status: "SUCCEEDED",
        purpose: "GOODWILL",
        cascadedAt: new Date(),
        refundId: `rfnd_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    await preparedWhen(claim, () =>
      prisma.$transaction((tx) =>
        coverWithGoodwill(tx, {
          paymentId: claim.a,
          owedPaise: PAID / 2,
          sendsPaise: 0,
          goodwillPaise: PAID / 2,
          key: "database-tier",
          reason: "database tier",
        }),
      ),
    );
    expect((await claim.next()).coversPaise).toBe(A / 2 + B);
  });

  it("stays with both bookings when its request had started first", async () => {
    const claim = await claimed();
    razorpayX.createPayout.mockImplementation(async () => {
      await refundHalf(claim);
      return { id: `pout_${claim.payoutId}`, status: "processing" };
    });
    await claim.send();
    expect((await claim.payout()).status).toBe("PROCESSING");
    expect(await claim.shares()).toEqual({
      a: ["BATCHED", claim.payoutId],
      b: ["BATCHED", claim.payoutId],
    });
  });
});
