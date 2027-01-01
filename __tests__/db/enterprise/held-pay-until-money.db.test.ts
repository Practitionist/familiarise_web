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
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import { releaseSponsorTrustPark } from "../../../lib/payments/payouts/trust-park";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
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

  vi.stubEnv("PAYMENTS_LIVE_FROM", new Date().toISOString());
  const real = await session(member);
  expect(await payOf(real)).toBe("PENDING_TRUST");
  const realInvoice = (await bill(member)).invoiceId!;
  await payByCard({ ...member, parentId: real }, realInvoice);
  expect(await payOf(real)).toBe("PENDING");
  expect(await payOf(await session(member))).toBe("PENDING");
});
