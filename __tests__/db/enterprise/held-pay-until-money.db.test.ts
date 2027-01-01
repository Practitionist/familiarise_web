/**
 * The pay of a sponsor we have not verified is held until real money came for one of its invoices, or we verify it. An
 * invoice its credit notes settle brings none, so it releases only the pay of its own bookings. Real checkout, rollup
 * and refunds on real Postgres; a session is ₹1,180.00 and pays ₹800.00.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sponsoredBy } from "./harness-member-paid";
import { bill } from "./harness-member-charge";
import { payByCard } from "./harness-invoice-credit";
import { book, type Member } from "./harness-mentorship-limit";
import { deriveEarningPresentation } from "../../../lib/dashboard/earnings-state";
import {
  invoiceOutstandingPaise,
  readUnusedCreditPaise,
} from "../../../lib/payments/billing/invoice-balance";
import { recordBankTransferReceipt } from "../../../lib/payments/billing/org-invoice-settlement";
import { applyOrgInvoiceCapture } from "../../../lib/payments/billing/org-invoice-settlement";
import type { CaptureTimeEvidence } from "../../../lib/payments/webhooks/capture-time";
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import { releaseSponsorTrustPark } from "../../../lib/payments/payouts/trust-park";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { nextWholeSecond } from "../../fixtures/whole-second";
import { futureAt, seedHost } from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";

runAsRegisteredPlatform();
afterEach(() => vi.unstubAllEnvs());

const PRICE = 118_000;

/** A sponsor that pays by monthly invoice and waits for our check, with one member. */
async function unverified(): Promise<Member> {
  const member = await sponsoredBy("INVOICE", {
    limit: 20,
    terms: { overageBehavior: "BLOCK" },
  });
  await prisma.organization.update({
    where: { id: member.orgId },
    data: { status: "PENDING_VERIFICATION" },
  });
  return member;
}

let hour = 0;
/** One booked session; answers its payment. */
async function session(member: Member): Promise<string> {
  const host = await seedHost();
  await publishEveryHour(host);
  const { id } = await seedConsultationPlan(host, "Held pay");
  hour += 1;
  await book(
    member,
    consultationCheckout(
      id,
      futureAt(6 + hour, 10),
      `held-${randomUUID()}`,
    ) as Parameters<typeof book>[1],
  );
  const { id: paymentId } = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  return paymentId;
}
const payOf = async (paymentId: string) =>
  (
    await prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId },
      select: { status: true },
    })
  ).status;

async function giveBack(paymentId: string, amountPaise: number) {
  const { id: refundId } = await prisma.refund.create({
    data: {
      paymentId,
      amountPaise,
      refundId: `internal_${randomUUID()}`,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
    },
    select: { id: true },
  });
  await prisma.$transaction((tx) =>
    applyRefundCascade(tx, {
      paymentId,
      refundId,
      amountPaise,
      reason: "the learner left",
    }),
  );
}
const transfer = ({ orgId }: Member, invoiceId: string, amountPaise: number) =>
  prisma.$transaction((tx) =>
    recordBankTransferReceipt(tx, {
      organizationId: orgId,
      invoiceId,
      utr: `UTR${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
      amountPaise,
      receivedOn: new Date(),
      recordedById: randomUUID(),
      actorOrgMembershipId: null as never,
    }),
  );
const settled = async (invoiceId: string) =>
  (
    await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { status: true },
    })
  ).status === "PAID";

/** Its only invoice was credited in full; a session booked before that is not billed yet. */
async function creditedToNothing() {
  const member = await unverified();
  const first = await session(member);
  const invoiceId = (await bill(member)).invoiceId!;
  const later = await session(member);
  await giveBack(first, PRICE);
  expect(await settled(invoiceId)).toBe(true);
  return { member, invoiceId, later };
}

describe("an invoice credited in full, with ₹0.00 received", () => {
  it("leaves the pay of a booking not billed yet held, and says so to the expert", async () => {
    const { later } = await creditedToNothing();
    expect(await payOf(later)).toBe("PENDING_TRUST");
    const row = await prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId: later },
    });
    expect(
      deriveEarningPresentation(
        {
          status: row.status,
          expertSharePaise: row.expertSharePaise,
          refundedSharePaise: row.refundedSharePaise,
          holdUntilAt: row.holdUntilAt,
          sponsorOrgName: "Acme",
        },
        {
          now: new Date(),
          livePayoutsEnabled: true,
          readyPaise: 0,
          batchPayoutsCreatedAt: [],
          payoutBlocked: false,
          payoutsPaused: false,
          nextBatchTakesPaise: null,
        },
      ),
    ).toMatchObject({
      line: "Waiting for Acme's first paid invoice",
      availableOn: null,
    });
  });

  it("is no first payment: the next booking's pay is held as well", async () => {
    const { member } = await creditedToNothing();
    expect(await payOf(await session(member))).toBe("PENDING_TRUST");
  });

  it("the next invoice, paid by card, releases it, and later pay is not held", async () => {
    const { member, later } = await creditedToNothing();
    const next = (await bill(member)).invoiceId!;
    const unbilled = await session(member);
    await payByCard({ ...member, parentId: later }, next);
    expect(await payOf(later)).toBe("PENDING");
    expect(await payOf(unbilled)).toBe("PENDING");
    expect(await payOf(await session(member))).toBe("PENDING");
  });

  it("verifying the sponsor releases it", async () => {
    const { member, later } = await creditedToNothing();
    await prisma.$transaction((tx) =>
      releaseSponsorTrustPark(tx, member.orgId),
    );
    expect(await payOf(later)).toBe("PENDING");
  });
});

it("part of it was paid and the rest credited: money came, so all of it is released", async () => {
  const member = await unverified();
  const first = await session(member);
  const second = await session(member);
  const invoiceId = (await bill(member)).invoiceId!;
  const later = await session(member);
  await transfer(member, invoiceId, PRICE);
  expect(await payOf(later)).toBe("PENDING_TRUST");
  await giveBack(first, PRICE);
  expect(await settled(invoiceId)).toBe(true);
  expect(await payOf(second)).toBe("PENDING");
  expect(await payOf(later)).toBe("PENDING");
});

it("credit from an earlier invoice is money that came once, and an unpaid invoice leaves none", async () => {
  const { member } = await creditedToNothing();
  // Nobody paid the first invoice, so its notes are no credit for the next.
  expect(await readUnusedCreditPaise(prisma, member.orgId)).toBe(0);

  const booked = await session(member);
  const paidId = (await bill(member)).invoiceId!;
  await payByCard({ ...member, parentId: booked }, paidId);
  await giveBack(booked, PRICE);
  expect(await readUnusedCreditPaise(prisma, member.orgId)).toBe(PRICE);
  // Rows held again by hand: with that money in, nothing would be held any more.
  const next = await session(member);
  await prisma.expertEarnings.updateMany({
    where: { paymentId: next },
    data: { status: "PENDING_TRUST" },
  });
  const byCredit = (await bill(member)).invoiceId!;
  expect(await invoiceOutstandingPaise(prisma, byCredit)).toBe(0);
  expect(await settled(byCredit)).toBe(true);
  expect(await payOf(next)).toBe("PENDING");
});

it("an invoice paid on test keys before the go-live moment is no real money: new pay is held until one is paid after it", async () => {
  const member = await unverified();
  const practice = await session(member);
  const practiceInvoice = (await bill(member)).invoiceId!;
  await payByCard({ ...member, parentId: practice }, practiceInvoice);
  expect(await payOf(await session(member))).toBe("PENDING");

  vi.stubEnv("PAYMENTS_LIVE_FROM", await nextWholeSecond());
  const real = await session(member);
  expect(await payOf(real)).toBe("PENDING_TRUST");
  const realInvoice = (await bill(member)).invoiceId!;
  await payByCard({ ...member, parentId: real }, realInvoice);
  expect(await payOf(real)).toBe("PENDING");
  expect(await payOf(await session(member))).toBe("PENDING");
});

describe("an invoice from before the go-live moment whose card payment we process after it", () => {
  const MINUTE = 60_000;
  /** A moment in the middle of an India day, so the day before and the day after are never in doubt. */
  const MOMENT = new Date("2026-12-31T12:00:00+05:30");
  const minutes = (n: number) => new Date(MOMENT.getTime() + n * MINUTE);

  /** The invoice is dated before the moment; one real session is booked after it and not billed. */
  async function paidAfter(
    captureTime: CaptureTimeEvidence,
    signedAt?: Date,
    event: "payment.captured" | "order.paid" = "payment.captured",
  ): Promise<{ member: Member; unbilled: string }> {
    const member = await unverified();
    await session(member);
    const invoiceId = (await bill(member)).invoiceId!;
    await prisma.organizationInvoice.update({
      where: { id: invoiceId },
      data: { createdAt: minutes(-2_880) },
    });
    vi.stubEnv("PAYMENTS_LIVE_FROM", MOMENT.toISOString());
    const unbilled = await session(member);
    expect(await payOf(unbilled)).toBe("PENDING_TRUST");
    const gatewayPaymentId = `pay_${randomUUID()}`;
    if (signedAt) {
      await prisma.webhookEvent.create({
        data: {
          provider: "RAZORPAY",
          eventId: `${event}:${gatewayPaymentId}:${randomUUID()}`,
          eventType: event,
          signature: "signed",
          payload: {
            event,
            created_at: signedAt.getTime() / 1000,
          },
        },
      });
    }
    const outcome = await prisma.$transaction((tx) =>
      applyOrgInvoiceCapture(tx, {
        invoiceId,
        gatewayPaymentId,
        gatewayOrderId: `order_${randomUUID()}`,
        capturedPaise: PRICE,
        captureTime,
        notesOrganizationId: member.orgId,
      }),
    );
    expect(outcome.kind).toBe("PAID");
    return { member, unbilled };
  }

  it.each<[string, CaptureTimeEvidence, Date | undefined, string]>([
    [
      "taken on test keys the day before: held",
      { kind: "signed_event", at: minutes(-1_440) },
      undefined,
      "PENDING_TRUST",
    ],
    [
      "taken on test keys the same day, one minute before: held",
      { kind: "signed_event", at: minutes(-1) },
      minutes(-1),
      "PENDING_TRUST",
    ],
    [
      "started before it, with no signed time: held",
      { kind: "payment_started", at: minutes(-1) },
      undefined,
      "PENDING_TRUST",
    ],
    [
      "no time known at all: held",
      { kind: "payment_started" },
      undefined,
      "PENDING_TRUST",
    ],
    [
      "started before it, signed one minute after it: released",
      { kind: "payment_started", at: minutes(-1) },
      minutes(1),
      "PENDING",
    ],
    [
      "taken the next day: released",
      { kind: "signed_event", at: minutes(1_440) },
      undefined,
      "PENDING",
    ],
  ])("%s", async (_, captureTime, signedAt, expected) => {
    const { member, unbilled } = await paidAfter(captureTime, signedAt);
    expect(await payOf(unbilled)).toBe(expected);
    // A session booked next asks the same question and gets the same answer.
    expect(await payOf(await session(member))).toBe(expected);
  });

  it("an order.paid event, filed under the payment it carries, proves the time as well", async () => {
    const { unbilled } = await paidAfter(
      { kind: "payment_started", at: minutes(-1) },
      minutes(1),
      "order.paid",
    );
    expect(await payOf(unbilled)).toBe("PENDING");
  });

  it("tells staff when the time is not proven", async () => {
    const { member } = await paidAfter({ kind: "payment_started" });
    const { id } = await prisma.organizationInvoice.findFirstOrThrow({
      where: { organizationId: member.orgId },
    });
    expect(
      await prisma.systemEvent.count({
        where: {
          message: { startsWith: "CAPTURE_TIME_UNPROVEN" },
          context: { path: ["payableId"], equals: id },
        },
      }),
    ).toBe(1);
  });

  it("credit that only practice money left holds even the pay of the invoice it covers, until real money comes", async () => {
    const member = await unverified();
    const practice = await session(member);
    const practiceInvoice = (await bill(member)).invoiceId!;
    await payByCard({ ...member, parentId: practice }, practiceInvoice);
    await giveBack(practice, PRICE);
    vi.stubEnv("PAYMENTS_LIVE_FROM", await nextWholeSecond());

    const real = await session(member);
    const covered = (await bill(member)).invoiceId!;
    expect(await settled(covered)).toBe(true);
    expect(await payOf(real)).toBe("PENDING_TRUST");

    const next = await session(member);
    const paidInvoice = (await bill(member)).invoiceId!;
    await transfer(member, paidInvoice, PRICE);
    expect(await payOf(next)).toBe("PENDING");
    expect(await payOf(real)).toBe("PENDING");
  });
});
