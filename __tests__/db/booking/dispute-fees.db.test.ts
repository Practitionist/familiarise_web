/**
 * A pre-arbitration or arbitration fee on a dispute, on Postgres: booked once per phase, to whoever is paid for the
 * expert confirmed at fault for a session this payer held, else to the platform; moved once when a ruling comes later,
 * and given back to whoever bore it. What a payee had already paid of a returned fee is in `dispute-fee-credits`.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { gatewayReads } from "./harness-edges";
import { CONSULTATION_PRICE_PAISE, never } from "./harness-discovery";
import {
  dispute,
  disputedConsultation,
  FEE,
  fee,
  orgOwes,
  owedBy,
  rule,
  salariedConsultation,
  seedShare,
  takeFromPayout,
} from "./harness-dispute-fees";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import {
  acceptedCoInstructor,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { seedUnpaidMemberOverage } from "./harness-overage";
import { processRazorpayWebhookEvent } from "../../../app/api/webhooks/razorpay-dispatch";
import { discoverGatewayDisputes } from "../../../lib/payments/discovery/dispute-discovery";
import {
  followDisputeFeeFaults,
  recordDisputeFee,
} from "../../../lib/payments/dispute-fee";
import { ledgerBalancePaise } from "../../../lib/payments/ledger/post";
import { readExpertDebt } from "../../../lib/data/expert-debt";

const linesOf = async (idempotencyKey: string) => {
  const txn = await prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  return (
    txn &&
    Object.fromEntries(
      txn.entries.map((e) => [
        `${e.direction} ${e.account.kind}`,
        Number(e.amountPaise),
      ]),
    )
  );
};

const feeOf = (disputeId: string) =>
  prisma.disputeFee.findMany({
    where: { dispute: { disputeId } },
    select: {
      phase: true,
      expertProfileId: true,
      organizationId: true,
      reversedAt: true,
    },
  });

beforeEach(() => {
  gatewayReads.listDisputes.mockReset();
  gatewayReads.fetchPayment.mockReset();
});

describe("who pays the bank's fee", () => {
  it("the platform, when no session was ruled against the expert, once however often it is delivered", async () => {
    const { host, payment, disputeId } = await disputedConsultation();
    // A verdict nobody confirmed blames no one.
    await rule(payment.appointmentId!, "HOST_ABSENT", false);

    await Promise.all([
      recordDisputeFee(disputeId, fee()),
      recordDisputeFee(disputeId, fee()),
    ]);
    await recordDisputeFee(disputeId, fee());

    expect(await linesOf(`dispute-fee:${disputeId}:PRE_ARBITRATION`)).toEqual({
      "DEBIT DISPUTE_COST": FEE,
      "CREDIT GATEWAY_CLEARING": FEE,
    });
    expect(await feeOf(disputeId)).toHaveLength(1);
    expect(await owedBy(host.expertProfileId)).toBe(0);
  });

  it("the organisation, when the expert at fault is salaried and this payment pays it; its next payout pays the fee", async () => {
    const { host, payment, disputeId, orgId } = await salariedConsultation();
    await rule(payment.appointmentId!, "HOST_ABSENT", true);

    await recordDisputeFee(disputeId, fee());
    await recordDisputeFee(disputeId, fee());

    expect(await feeOf(disputeId)).toMatchObject([
      { expertProfileId: null, organizationId: orgId },
    ]);
    expect(await owedBy(host.expertProfileId)).toBe(0);
    expect(await orgOwes(orgId)).toBe(FEE);
    // The payable is untouched by the fee alone: only a payout's recovery takes from it.
    expect(
      await ledgerBalancePaise(prisma, {
        kind: "ORG_PAYABLE",
        organizationId: orgId,
      }),
    ).toBe(0);
    await takeFromPayout({ rail: "ORG", organizationId: orgId }, FEE);
    expect(await orgOwes(orgId)).toBe(0);
  });

  it("the platform, when the booking pays neither the expert nor an organisation", async () => {
    const { host, payment, disputeId } = await disputedConsultation();
    await prisma.expertEarnings.updateMany({
      where: { paymentId: payment.id },
      data: { expertSharePaise: 0 },
    });
    await rule(payment.appointmentId!, "HOST_ABSENT", true);
    await recordDisputeFee(disputeId, fee());
    expect(await linesOf(`dispute-fee:${disputeId}:PRE_ARBITRATION`)).toEqual({
      "DEBIT DISPUTE_COST": FEE,
      "CREDIT GATEWAY_CLEARING": FEE,
    });
    expect(await owedBy(host.expertProfileId)).toBe(0);
  });

  it("a disputed charge for extra sessions blames the expert only for a session that charge paid for", async () => {
    const { host, payment } = await disputedConsultation();
    await rule(payment.appointmentId!, "HOST_ABSENT", true);
    const { id: missed } = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: payment.appointmentId! },
      select: { id: true },
    });
    const side = await seedUnpaidMemberOverage(
      { id: payment.id, amountPaise: Number(payment.amountPaise) },
      payment.userId,
    );
    const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
    await prisma.payment.update({
      where: { id: side.id },
      data: { paymentStatus: "SUCCEEDED", gatewayPaymentId },
    });
    // The whole booking was metered at once, so the charge covers its only session.
    const first = await dispute(gatewayPaymentId);
    await recordDisputeFee(first, fee());
    expect(await feeOf(first)).toMatchObject([
      { expertProfileId: host.expertProfileId },
    ]);

    // Two batches: the missed session, then one the member paid extra for and the expert held.
    const { orgMembershipId, id: utilizationId } =
      await prisma.bookingUtilization
        .findUniqueOrThrow({
          where: { paymentId: payment.id },
          select: {
            id: true,
            programAssignment: { select: { orgMembershipId: true } },
          },
        })
        .then((u) => ({
          id: u.id,
          orgMembershipId: u.programAssignment.orgMembershipId,
        }));
    const meter = () =>
      prisma.usageLedgerEntry.create({
        data: {
          orgMembershipId,
          paymentId: payment.id,
          engagementsConsumed: 1,
          priceAtBookingPaise: 0,
        },
      });
    const covered = await meter();
    const extra = await meter();
    await prisma.bookingUtilization.update({
      where: { id: utilizationId },
      data: { appointmentIds: [missed, randomUUID()] },
    });
    const chargedFor = (batchKey: string) =>
      prisma.overageEvent.updateMany({
        where: { paymentId: side.id },
        data: { batchKey },
      });
    await chargedFor(extra.id);
    const second = await dispute(gatewayPaymentId);
    await recordDisputeFee(second, fee());
    expect(await feeOf(second)).toMatchObject([{ expertProfileId: null }]);

    await chargedFor(covered.id);
    await followDisputeFeeFaults(never, 500);
    expect(await feeOf(second)).toMatchObject([
      { expertProfileId: host.expertProfileId },
    ]);
  });

  it("the expert, when they were confirmed absent; the next phase is a fee of its own", async () => {
    const { host, payment, disputeId } = await disputedConsultation();
    await rule(payment.appointmentId!, "HOST_ABSENT", true);

    await recordDisputeFee(disputeId, fee());
    await recordDisputeFee(disputeId, fee({ phase: "arbitration", amount: 1 }));

    expect(await linesOf(`dispute-fee:${disputeId}:PRE_ARBITRATION`)).toEqual({
      "DEBIT EXPERT_RECEIVABLE": FEE,
      "CREDIT GATEWAY_CLEARING": FEE,
    });
    expect(await owedBy(host.expertProfileId)).toBe(FEE + 1);
    const debt = await readExpertDebt(prisma, host.expertProfileId);
    expect(debt.lines[0]).toMatchObject({
      kind: "OWED",
      driver: "DISPUTE_FEE",
    });
    expect(debt.howRecovered).toContain("a bank fee on a disputed payment");
  });

  it("from the webhook that names it, also when we cannot read it: the dispute itself still moves", async () => {
    const { gatewayPaymentId, disputeId } = await disputedConsultation();
    const deliver = async (event: string, status: string, sentFee: unknown) => {
      const eventId = `evt_dbtier_${randomUUID()}`;
      const body = {
        entity: "event",
        account_id: "acc_dbtier",
        event,
        contains: ["dispute"],
        payload: {
          dispute: {
            entity: {
              id: disputeId,
              entity: "dispute",
              payment_id: gatewayPaymentId,
              amount: CONSULTATION_PRICE_PAISE,
              currency: "INR",
              amount_deducted: 0,
              reason_code: "goods_not_received",
              respond_by: Math.floor(Date.now() / 1000) + 5 * 24 * 3600,
              status,
              phase: "pre_arbitration",
              created_at: Math.floor(Date.now() / 1000),
              fee: sentFee,
            },
          },
        },
        created_at: Math.floor(Date.now() / 1000),
      };
      await prisma.webhookEvent.create({
        data: {
          provider: "RAZORPAY",
          eventId,
          eventType: event,
          payload: body,
        },
      });
      await processRazorpayWebhookEvent(body, event, eventId);
      return prisma.webhookEvent.findFirstOrThrow({
        where: { eventId },
        select: { isProcessed: true, error: true },
      });
    };
    const processed = { isProcessed: true, error: null };

    expect(
      await deliver("payment.dispute.under_review", "under_review", "₹3,000"),
    ).toEqual(processed);
    expect(await feeOf(disputeId)).toEqual([]);
    expect(
      await prisma.systemEvent.count({
        where: { correlationId: `dispute-fee-unbooked:${disputeId}` },
      }),
    ).toBe(1);

    expect(await deliver("payment.dispute.won", "won", fee())).toEqual(
      processed,
    );
    expect(await feeOf(disputeId)).toEqual([
      {
        phase: "PRE_ARBITRATION",
        expertProfileId: null,
        organizationId: null,
        reversedAt: null,
      },
    ]);
    expect(
      await prisma.dispute.findUniqueOrThrow({
        where: { disputeId },
        select: { status: true },
      }),
    ).toEqual({ status: "WON" });
  });

  it("never for a class session the payer did not hold, nor for a co-host who is not at fault", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, {
      price: 800_000,
      sessions: 4,
      delivered: 4,
    });
    const cohost = await acceptedCoInstructor(cls.classId);
    const { paymentId } = await seatClassBuyer(cls, {
      price: 800_000,
      sessions: 4,
    });
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: cls.appointmentId, paymentId },
      data: { sessionsSold: [3, 4], sessionsPurchased: 2 },
    });
    await seedShare(paymentId, host.expertProfileId);
    await seedShare(paymentId, cohost.expertProfileId);
    const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
    await prisma.payment.update({
      where: { id: paymentId },
      data: { gatewayPaymentId },
    });
    await rule(cls.appointmentId, "CUT_SHORT", true, 1);
    const disputeId = await dispute(gatewayPaymentId);

    await recordDisputeFee(disputeId, fee());
    expect(await feeOf(disputeId)).toMatchObject([{ expertProfileId: null }]);

    // Session 3 is one the seat covers: the fee follows the ruling to the host, and only to them.
    await rule(cls.appointmentId, "CUT_SHORT", true, 3);
    await followDisputeFeeFaults(never, 500);
    expect(await feeOf(disputeId)).toMatchObject([
      { expertProfileId: host.expertProfileId },
    ]);
    expect(await owedBy(cohost.expertProfileId)).toBe(0);
  });
});

describe("a ruling after the fee is booked", () => {
  it("moves it to the expert once, and a later change leaves it there", async () => {
    const { host, payment, disputeId } = await disputedConsultation();
    await recordDisputeFee(disputeId, fee());
    await rule(payment.appointmentId!, "HOST_ABSENT", true);

    await Promise.all([
      followDisputeFeeFaults(never, 500),
      followDisputeFeeFaults(never, 500),
    ]);

    expect(
      await linesOf(`dispute-fee-moved:${disputeId}:PRE_ARBITRATION`),
    ).toEqual({ "DEBIT EXPERT_RECEIVABLE": FEE, "CREDIT DISPUTE_COST": FEE });
    expect(await owedBy(host.expertProfileId)).toBe(FEE);

    await rule(payment.appointmentId!, "HELD", true);
    await followDisputeFeeFaults(never, 500);
    expect(await owedBy(host.expertProfileId)).toBe(FEE);
  });

  it("takes it off an expert who is cleared", async () => {
    const { host, payment, disputeId } = await disputedConsultation();
    await rule(payment.appointmentId!, "CUT_SHORT", true);
    await recordDisputeFee(disputeId, fee());
    await rule(payment.appointmentId!, "HELD", true);

    await followDisputeFeeFaults(never, 500);

    expect(
      await linesOf(`clawback-void:dispute-fee:${disputeId}:PRE_ARBITRATION`),
    ).toEqual({ "DEBIT DISPUTE_COST": FEE, "CREDIT EXPERT_RECEIVABLE": FEE });
    expect(await owedBy(host.expertProfileId)).toBe(0);
    expect(
      (await readExpertDebt(prisma, host.expertProfileId)).lines,
    ).toMatchObject([{ kind: "OWED" }, { kind: "VOIDED" }]);
  });
});

describe("a fee the bank gives back", () => {
  it("goes back to the platform when the platform paid it", async () => {
    const { disputeId } = await disputedConsultation();
    await recordDisputeFee(disputeId, fee());
    await recordDisputeFee(disputeId, fee({ reversed: true }));
    await recordDisputeFee(disputeId, fee({ reversed: true }));
    expect(
      await linesOf(`dispute-fee-reversed:${disputeId}:PRE_ARBITRATION`),
    ).toEqual({
      "DEBIT GATEWAY_CLEARING": FEE,
      "CREDIT DISPUTE_COST": FEE,
    });
  });
});

it("books nothing in another currency, and says so once", async () => {
  const { disputeId } = await disputedConsultation();
  await recordDisputeFee(disputeId, fee({ currency: "USD", amount: 60_000 }));
  await recordDisputeFee(disputeId, fee({ currency: "USD", amount: 60_000 }));
  expect(await feeOf(disputeId)).toEqual([]);
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `dispute-fee-unbooked:${disputeId}` },
    }),
  ).toBe(1);
});

it("the discovery walk books a fee, and its return, on a dispute already recorded", async () => {
  const { gatewayPaymentId, disputeId } = await disputedConsultation();
  const listed = (over: Record<string, unknown>) => ({
    id: disputeId,
    payment_id: gatewayPaymentId,
    amount: CONSULTATION_PRICE_PAISE,
    currency: "INR",
    status: "open",
    phase: "pre_arbitration",
    amount_deducted: 0,
    fee: fee(over),
  });
  gatewayReads.listDisputes.mockResolvedValueOnce([listed({})]);
  expect(await discoverGatewayDisputes(never)).toMatchObject({ errors: [] });
  gatewayReads.listDisputes.mockResolvedValueOnce([listed({ reversed: true })]);
  await discoverGatewayDisputes(never);
  expect(await feeOf(disputeId)).toMatchObject([
    { reversedAt: expect.any(Date) },
  ]);
});
