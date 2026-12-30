/** An organisation whose paid invoice left ₹11,800.00 of credit, and the invoices that come after it. */
import { randomUUID } from "node:crypto";
import { expect } from "vitest";

import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { withSerializableRetry } from "../../../lib/db/serializable-retry";
import { createOrgInvoice } from "../../../lib/payments/billing/create-org-invoice";
import {
  invoiceOutstandingPaise,
  readCreditUses,
  readUnusedCreditPaise,
} from "../../../lib/payments/billing/invoice-balance";
import { applyOrgInvoiceCapture } from "../../../lib/payments/billing/org-invoice-settlement";
import { voidOrgInvoice } from "../../../lib/payments/billing/org-invoice-void";
import { mintInvoiceRefundCreditNote } from "../../../lib/payments/operations/refund";
import prisma, { type Tx } from "../../../lib/prisma";
import { EXTRA_CHARGE, seedOrgChargedSeat } from "../booking/harness-overage";
import { gatewayId } from "../booking/harness-webhook";
import { addressedOrg, bill, refund } from "./harness-member-charge";
import { opened, verdict } from "./harness-receipt-disputes";

export const CREDIT = EXTRA_CHARGE;
/** What a manual invoice of this much before GST asks for, and what it asks with it. */
export const BIG = { before: 4_237_288, total: 5_000_000 };
export const SMALL = { before: 423_729, total: 500_000 };

export interface Seat {
  orgId: string;
  userId: string;
  parentId: string;
}
export interface Paid extends Seat {
  source: string;
  sourcePayment: string;
}

export const serializable = <T>(run: (tx: Tx) => Promise<T>) =>
  withSerializableRetry(() =>
    prisma.$transaction(run, {
      isolationLevel: "Serializable",
      maxWait: 10_000,
      timeout: 15_000,
    }),
  );

/** The organisation pays what an invoice asks for by card. */
export async function payByCard({ orgId }: Seat, invoiceId: string) {
  const gatewayPaymentId = gatewayId("pay");
  const capturedPaise = await invoiceOutstandingPaise(prisma, invoiceId);
  const outcome = await prisma.$transaction((tx) =>
    applyOrgInvoiceCapture(tx, {
      invoiceId,
      gatewayPaymentId,
      gatewayOrderId: gatewayId("order"),
      capturedPaise,
      captureTime: { kind: "signed_event", at: new Date() },
      notesOrganizationId: orgId,
    }),
  );
  expect(outcome.kind).toBe("PAID");
  return gatewayPaymentId;
}

/** An invoice for ₹11,800.00, paid by card. */
export async function paidInvoice(): Promise<Paid> {
  const seat = await seedOrgChargedSeat("LICENSE", {
    beforeCharge: (s) => addressedOrg(s),
  });
  const source = (await bill(seat)).invoiceId!;
  return { ...seat, source, sourcePayment: await payByCard(seat, source) };
}

/** The booking on that invoice went back, so its credit note leaves all of it as credit. */
export async function withCredit(): Promise<Paid> {
  const org = await paidInvoice();
  await refund(org);
  return org;
}

export const raise = (
  tx: Tx,
  { orgId }: Seat,
  unitPrice: number,
  issueImmediately: boolean,
) =>
  createOrgInvoice(tx, {
    orgId,
    actorOrgMembershipId: null as never,
    input: {
      items: [{ description: "Programme fee", quantity: 1, unitPrice }],
      dueDate: new Date(Date.now() + 30 * 86_400_000),
      issueImmediately,
    },
  });
export const issue = async (org: Seat, { before }: { before: number }) =>
  (await prisma.$transaction((tx) => raise(tx, org, before, true))).invoice.id;

export const standing = async (invoiceId: string) => {
  const { status, totalPaise, igstPaise, cgstPaise, sgstPaise } =
    await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
  return {
    status,
    total: totalPaise,
    gst: igstPaise + cgstPaise + sgstPaise,
    toPay: await invoiceOutstandingPaise(prisma, invoiceId),
  };
};
export const left = ({ orgId }: Seat) => readUnusedCreditPaise(prisma, orgId);
export const usesOf = async (invoiceId: string) =>
  (await readCreditUses(prisma, [invoiceId]))(invoiceId);
export const voidIt = (
  { orgId }: Seat,
  invoiceId: string,
  mode: "REBILL" | "FORGIVE" = "FORGIVE",
) =>
  prisma.$transaction((tx) =>
    voidOrgInvoice(tx, {
      organizationId: orgId,
      invoiceId,
      mode,
      reason: "wrong address",
      actorOrgMembershipId: null as never,
    }),
  );
/** A credit note on an invoice, for a reason of its own. */
export const credit = (invoiceId: string, amountPaise: number) =>
  prisma.$transaction((tx) =>
    mintInvoiceRefundCreditNote(tx, {
      invoiceId,
      gatewayRefundId: `rfnd_${randomUUID()}`,
      amountPaise,
      reason: "agreed with the organisation",
    }),
  );
/** An active owner of the organisation, who hears about its money. */
export async function ownerOf({ orgId }: Pick<Seat, "orgId">) {
  const { id: userId } = await prisma.user.create({
    data: {
      name: "Owner",
      email: `o-${randomUUID()}@example.test`,
      emailVerified: true,
    },
  });
  await prisma.orgMembership.create({
    data: { organizationId: orgId, userId, role: "OWNER", status: "ACTIVE" },
  });
  return userId;
}

/** What a person's bells say, oldest first. */
export const bellsOf = async (userId: string) =>
  (
    await prisma.notificationOutbox.findMany({
      where: { recipients: { has: userId } },
      orderBy: { createdAt: "asc" },
      select: { payload: true },
    })
  ).map(({ payload }) => payload as { title?: string; content?: string });

/** The subjects of the emails staged for a person; this tier renders no body. */
export const emailsOf = (userId: string) =>
  prisma.emailOutbox.findMany({
    where: { deliveryUserId: userId },
    orderBy: { createdAt: "asc" },
    select: { subject: true },
  });

/** The gateway tells us it refunded `paise` of a payment; answers what repeats the same delivery. */
export async function gatewayRefunds(gatewayPaymentId: string, paise: number) {
  const refundId = gatewayId("rfnd");
  const deliver = () =>
    handleRefundCreated(
      refundId,
      `order_${randomUUID()}`,
      paise,
      "INR",
      "processed",
      gatewayPaymentId,
    );
  await deliver();
  return deliver;
}
export const lose = async (gatewayPaymentId: string, paise: number) => {
  const { disputeId } = await opened(gatewayPaymentId, paise / 100);
  await verdict(disputeId, "lost", paise);
};
