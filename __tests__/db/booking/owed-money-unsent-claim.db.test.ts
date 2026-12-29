/**
 * Money that becomes owed back on one booking while its payout is claimed and staged but not sent, on real
 * Postgres and both rails: a chargeback opens, or a refund falls due. Nothing goes to the bank, that booking's pay
 * is held, and the payout's other pay goes with the next one. Once the request to the bank has started the payout
 * stays. Booking A's ₹1,200 and booking B's ₹2,400 in one ₹3,600 payout.
 */
// First: the payout doubles must be registered before any module below loads.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
vi.mock("../../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks")>(
      "./harness-payout-mocks",
    )
  ).sendStartMock(),
);
import { randomUUID } from "node:crypto";
import prisma, { type Tx } from "../../../lib/prisma";
import { handleDisputeCreated } from "../../../app/api/webhooks/utils";
import {
  stampOwedOrHeld,
  stampRefundOwed,
  stampRefundsOwed,
} from "../../../lib/payments/operations/refund-owed";
import { OpsRefusal } from "../../../lib/backoffice/ops-refusal-error";
import { newId } from "../../../lib/ids/new-id";
import { holdPaymentForCase } from "../../../lib/support/case-holds";
import { firstCommitsWhileSecondWaits } from "./harness";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  payoutDoublesForSuite,
  razorpayX,
  sendStart,
} from "./harness-payout-mocks";
import {
  A,
  B,
  expertClaim,
  orgClaim,
  type Claim,
} from "./harness-unsent-claim";

openPayoutControlsForSuite();
payoutDoublesForSuite();
beforeEach(() => {
  sendStart.before = null;
  vi.stubEnv("ENABLE_LIVE_PAYOUTS", "true");
});

/** The bank opens a chargeback on booking A, as the gateway's webhook delivers it. */
async function openDispute({ a }: Claim, disputeId = `disp_${randomUUID()}`) {
  const gatewayPaymentId = `pay_dbtier_${a}`;
  await prisma.payment.update({
    where: { id: a },
    data: { gatewayPaymentId },
  });
  await handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    A,
    "INR",
    "fraud",
    "open",
    null,
    true,
  );
  return disputeId;
}

const marker = ({ a }: Claim, key = "cancel") => ({
  paymentId: a,
  amountPaise: 50_000,
  key: `${key}:${a}`,
  reason: "database tier",
});
const stamp = (claim: Claim) => (tx: Tx) => stampRefundOwed(tx, marker(claim));

const caseHold = ({ a }: Claim) =>
  prisma.$transaction((tx) =>
    holdPaymentForCase(tx, {
      caseId: newId(),
      paymentId: a,
      note: "database tier",
    }),
  );

/** Every way booking A's pay stops being payable, and how its share waits afterwards. */
const DOORS: [string, (c: Claim) => Promise<unknown>, string][] = [
  ["a chargeback opens", (c) => openDispute(c), "HELD"],
  ["a refund falls due", (c) => prisma.$transaction(stamp(c)), "READY"],
  [
    "a whole class's refunds fall due",
    (c) => prisma.$transaction((tx) => stampRefundsOwed(tx, [marker(c)])),
    "READY",
  ],
  [
    "a second refund falls due behind one already owed",
    async (c) => {
      await prisma.payment.update({
        where: { id: c.a },
        data: {
          refundOwedKey: `older:${c.a}`,
          refundOwedPaise: BigInt(10_000),
        },
      });
      await prisma.$transaction((tx) => stampOwedOrHeld(tx, marker(c)));
    },
    "HELD",
  ],
  ["staff hold it for a complaint", caseHold, "HELD"],
];

describe.each([
  { rail: "an expert's", claimed: expertClaim },
  { rail: "an organisation's", claimed: orgClaim },
])("$rail payout of two bookings", ({ claimed }) => {
  it.each(DOORS)(
    "claimed and not sent when %s: nothing is sent, and the other booking goes with the next payout",
    async (_, falls, waits) => {
      const claim = await claimed();
      sendStart.before = async () => {
        expect(await claim.staged()).toBe(true);
        await falls(claim);
      };

      await claim.send();

      expect(razorpayX.createPayout).not.toHaveBeenCalled();
      await claim.undone();
      expect(await claim.shares()).toEqual({
        a: [waits, null],
        b: ["READY", null],
      });
      const next = await claim.next();
      expect(next.coversPaise).toBe(B);
      expect(await claim.shares()).toEqual({
        a: [waits, null],
        b: ["BATCHED", next.id],
      });
    },
  );

  it.each(DOORS)(
    "stays with both bookings when its request had started before %s",
    async (_, falls) => {
      const claim = await claimed();
      razorpayX.createPayout.mockImplementation(async () => {
        // A staff hold says it came too late; the other doors just leave the payout.
        await falls(claim).catch((err: unknown) => {
          if (!(err instanceof OpsRefusal) || err.code !== "PAYOUT_IN_FLIGHT")
            throw err;
        });
        return { id: `pout_${claim.payoutId}`, status: "processing" };
      });

      await claim.send();

      expect((await claim.payout()).status).toBe("PROCESSING");
      expect(await claim.shares()).toEqual({
        a: ["BATCHED", claim.payoutId],
        b: ["BATCHED", claim.payoutId],
      });
    },
  );

  it("the same chargeback delivered again leaves the next payout alone", async () => {
    const claim = await claimed();
    let disputeId = "";
    sendStart.before = async () => {
      disputeId = await openDispute(claim);
    };
    await claim.send();
    const next = await claim.next();

    await openDispute(claim, disputeId);

    expect(await claim.shares()).toEqual({
      a: ["HELD", null],
      b: ["BATCHED", next.id],
    });
    expect(
      await prisma.earningsHold.count({
        where: { reason: "DISPUTE", ...holdsOf(claim.a) },
      }),
    ).toBe(1 + Number(claimed === orgClaim));
  });
});

/** The holds on every share of one payment. */
const holdsOf = (paymentId: string) => ({
  OR: [
    { expertEarnings: { paymentId } },
    { organizationEarnings: { paymentId } },
  ],
});

/** One booking paying an expert and an organisation: one payout not sent, the other with the bank. */
describe("a staff hold on a booking whose other payout the bank has", () => {
  it.each([
    ["the expert's", expertClaim, orgClaim],
    ["the organisation's", orgClaim, expertClaim],
  ])("is refused and leaves %s unsent payout alone", async (_, own, other) => {
    const [unsent, sent] = [await own(), await other()];
    const started = {
      status: "PROCESSING",
      sendStartedAt: new Date(),
    } as const;
    const toBookingA = {
      where: { paymentId: sent.a, status: "BATCHED" },
      data: { paymentId: unsent.a },
    } as const;
    if (other === orgClaim) {
      await prisma.organizationPayout.update({
        where: { id: sent.payoutId },
        data: started,
      });
      await prisma.organizationEarnings.updateMany(toBookingA);
    } else {
      await prisma.expertPayout.update({
        where: { id: sent.payoutId },
        data: started,
      });
      await prisma.expertEarnings.updateMany(toBookingA);
    }

    // A host's removal of an attendee records the refusal and commits the rest.
    const refused = await prisma.$transaction((tx) =>
      holdPaymentForCase(tx, {
        caseId: newId(),
        paymentId: unsent.a,
        note: "database tier",
      }).catch((error: unknown) => error),
    );

    expect(refused).toMatchObject({ code: "PAYOUT_IN_FLIGHT" });
    expect((await unsent.payout()).status).toBe("APPROVED");
    expect((await unsent.shares()).a).toEqual(["BATCHED", unsent.payoutId]);
  });
});

/** The send's start and the door on two connections: the later one waits on the payout row and reads what the first left. */
describe("the send's start on an open transaction", () => {
  const starts = (claim: Claim) => (tx: Tx) =>
    tx.expertPayout.updateMany({
      where: { id: claim.payoutId, status: "PROCESSING", sendStartedAt: null },
      data: { sendStartedAt: new Date() },
    });
  const unsentClaim = async () => {
    const claim = await expertClaim();
    await prisma.expertPayout.update({
      where: { id: claim.payoutId },
      data: { status: "PROCESSING" },
    });
    return claim;
  };

  it("first: the chargeback finds it started and leaves the payout", async () => {
    const claim = await unsentClaim();
    const [start, dispute] = await firstCommitsWhileSecondWaits(
      starts(claim),
      () => openDispute(claim),
    );
    expect(start).toMatchObject({ value: { count: 1 } });
    expect(dispute.status).toBe("fulfilled");
    expect((await claim.payout()).status).toBe("PROCESSING");
    expect((await claim.shares()).a).toEqual(["BATCHED", claim.payoutId]);
  });

  it("second: it finds the payout a due refund cancelled", async () => {
    const claim = await unsentClaim();
    const [owed, start] = await firstCommitsWhileSecondWaits(
      stamp(claim),
      starts(claim),
    );
    expect(owed).toMatchObject({ value: true });
    expect(start).toMatchObject({ value: { count: 0 } });
    expect((await claim.payout()).status).toBe("CANCELLED");
  });
});
