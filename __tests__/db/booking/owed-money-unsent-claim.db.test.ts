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
import {
  createOrgPayoutBatch,
  processOrgPayout,
} from "../../../lib/payments/payouts/org-payout-service";
import {
  createPayoutBatch,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import {
  firstCommitsWhileSecondWaits,
  HOUR_MS,
  seedHost,
  seedLearner,
} from "./harness";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  approvedOrgPayout,
  mintApproved,
  seedReadyEarning,
  seedVerifiedAccount,
} from "./harness-payout-failures";
import {
  payoutDoublesForSuite,
  razorpayX,
  sendStart,
} from "./harness-payout-mocks";
import { balancePaise, seedDebt } from "./harness-payouts";

openPayoutControlsForSuite();
payoutDoublesForSuite();
beforeEach(() => {
  sendStart.before = null;
  vi.stubEnv("ENABLE_LIVE_PAYOUTS", "true");
});

const A = 120_000;
const B = 240_000;
const DEBT = 100_000;

/** What a cancelled claim leaves on the payout. */
const UNDONE = {
  status: "CANCELLED",
  tdsDeductedAt: null,
  debitAccountHash: null,
  sentFundAccountId: null,
  sendStartedAt: null,
};

/** The bookings' payments, and what the test reads of the payout that holds their pay. */
interface Claim {
  a: string;
  b: string;
  payoutId: string;
  send: () => Promise<unknown>;
  payout: () => Promise<{ status: string; sendStartedAt: Date | null }>;
  /** Its money and dates are staged. */
  staged: () => Promise<boolean>;
  /** Its tax and the debt it recovered are given back. */
  undone: () => Promise<void>;
  shares: () => Promise<Record<"a" | "b", [string, string | null]>>;
  /** Mints the payee's next payout: its id, and the pay it covers before tax. */
  next: () => Promise<{ id: string; coversPaise: number }>;
}

/** An expert's two shares in one approved payout that takes back a ₹1,000 debt. */
async function expertClaim(): Promise<Claim> {
  const { expertProfileId } = await seedHost();
  await seedVerifiedAccount(expertProfileId);
  await seedDebt(expertProfileId, DEBT);
  const share = async (paise: number) =>
    seedReadyEarning(expertProfileId, (await seedLearner()).userId, paise);
  const [a, b] = [await share(A), await share(B)];
  const { id, amountPaise } = await mintApproved(expertProfileId);
  expect(amountPaise).toBe(A + B);
  const payout = () => prisma.expertPayout.findUniqueOrThrow({ where: { id } });
  const of = async (earningId: string): Promise<[string, string | null]> => {
    const row = await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
    });
    return [row.status, row.payoutId];
  };
  return {
    a: a.paymentId,
    b: b.paymentId,
    payoutId: id,
    send: () => processPayoutById(id),
    payout,
    staged: async () => {
      const row = await payout();
      return row.tdsAmountPaise > 0 && row.dailyCapAdmittedAt !== null;
    },
    undone: async () => {
      expect(await payout()).toMatchObject({
        ...UNDONE,
        dailyCapAdmittedAt: null,
        tdsAmountPaise: 0,
        netAmountPaise: null,
      });
      expect(await balancePaise("EXPERT_RECEIVABLE", expertProfileId)).toBe(
        DEBT,
      );
    },
    shares: async () => ({ a: await of(a.id), b: await of(b.id) }),
    next: async () => {
      const { batchId } = await createPayoutBatch([expertProfileId]);
      const row = await prisma.expertPayout.findFirstOrThrow({
        where: { expertProfileId, batchId },
      });
      return { id: row.id, coversPaise: row.amountPaise };
    },
  };
}

/** The same two shares of an organisation. */
async function orgClaim(): Promise<Claim> {
  const host = await seedHost();
  const { orgId } = await seedOrgWithExpert(host);
  const share = async (paise: number) => {
    // The expert's own share is not the subject: it waits.
    const expert = await seedReadyEarning(
      host.expertProfileId,
      (await seedLearner()).userId,
      paise,
    );
    await prisma.expertEarnings.update({
      where: { id: expert.id },
      data: { status: "PENDING", holdUntilAt: null },
    });
    return prisma.organizationEarnings.create({
      data: {
        organizationId: orgId,
        paymentId: expert.paymentId,
        grossAmountPaise: expert.grossAmountPaise,
        platformFeePaise: BigInt(0),
        orgSharePaise: BigInt(paise),
        expertSharePaise: BigInt(0),
        status: "READY",
        holdUntilAt: new Date(Date.now() - HOUR_MS),
      },
    });
  };
  const [a, b] = [await share(A), await share(B)];
  const id = await approvedOrgPayout(orgId);
  const payout = () =>
    prisma.organizationPayout.findUniqueOrThrow({ where: { id } });
  expect((await payout()).netPayoutPaise).toBe(A + B);
  const of = async (earningId: string): Promise<[string, string | null]> => {
    const row = await prisma.organizationEarnings.findUniqueOrThrow({
      where: { id: earningId },
    });
    return [row.status, row.orgPayoutId];
  };
  return {
    a: a.paymentId,
    b: b.paymentId,
    payoutId: id,
    send: () => processOrgPayout(id),
    payout,
    staged: async () => (await payout()).tdsDeductedAt !== null,
    undone: async () => expect(await payout()).toMatchObject(UNDONE),
    shares: async () => ({ a: await of(a.id), b: await of(b.id) }),
    next: async () => {
      const { payoutId } = await createOrgPayoutBatch(
        orgId,
        new Date(Date.now() - 90 * 24 * HOUR_MS),
        new Date(Date.now() + 24 * HOUR_MS),
      );
      const row = await prisma.organizationPayout.findUniqueOrThrow({
        where: { id: payoutId },
      });
      return { id: row.id, coversPaise: row.netPayoutPaise };
    },
  };
}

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

/** Every way money falls due on booking A, and how its share waits afterwards. */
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
        await falls(claim);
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
