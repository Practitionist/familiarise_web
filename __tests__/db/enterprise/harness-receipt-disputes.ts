/** Organisations, credited top-ups, paid invoices and the webhook's own dispute handlers, for the receipt dispute suites. */
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import { gatewayId } from "../booking/harness-webhook";
import {
  confirmTopUp,
  walletDebit,
} from "../../../lib/api/organizations/wallet";
import { applyOrgInvoiceCapture } from "../../../lib/payments/billing/org-invoice-settlement";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { readWalletDebt } from "../../../lib/payments/ledger/wallet-debt";
import {
  assertNoDisputePause,
  walletHolds,
} from "../../../lib/payments/wallet-dispute";
import {
  handleDisputeCreated,
  handleDisputeUpdated,
} from "../../../app/api/webhooks/utils";

export const RUPEE = 100;
export const DAY = 86_400_000;

export async function seedOrg(fundingSource: "WALLET" | "INVOICE") {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource,
    },
  });
  await prisma.organization.create({
    data: {
      id: orgId,
      name: `Org ${orgId.slice(0, 6)}`,
      slug: `org-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  const owner = await prisma.user.create({
    data: {
      name: "Owner",
      email: `owner-${orgId}@example.test`,
      emailVerified: true,
    },
  });
  await prisma.orgMembership.create({
    data: {
      organizationId: orgId,
      userId: owner.id,
      role: "OWNER",
      status: "ACTIVE",
    },
  });
  return { orgId, billingAccountId: account.id, ownerId: owner.id };
}
export interface Org {
  orgId: string;
  billingAccountId: string;
}

/** A top-up the capture webhook credited. */
export async function topUp(org: Org, rupees: number) {
  const key = randomUUID();
  const gatewayPaymentId = gatewayId("pay");
  const { id } = await prisma.walletTopUp.create({
    data: {
      billingAccountId: org.billingAccountId,
      amountPaise: rupees * RUPEE,
      clientIdempotencyKey: key,
      gatewayOrderId: gatewayId("order"),
    },
  });
  const confirm = () =>
    confirmTopUp(prisma, {
      clientIdempotencyKey: key,
      gatewayPaymentId,
      amountPaise: rupees * RUPEE,
    });
  return { id, key, gatewayPaymentId, confirm };
}

export async function creditedTopUp(org: Org, rupees: number) {
  const made = await topUp(org, rupees);
  await made.confirm();
  return made;
}

/** A booking the wallet paid for, with its journal line. */
export const spend = (org: Org, rupees: number) =>
  prisma.$transaction(async (tx) => {
    await walletDebit(tx, {
      billingAccountId: org.billingAccountId,
      amountPaise: rupees * RUPEE,
      reason: "BOOKING",
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `booking:${randomUUID()}`,
      kind: "BOOKING",
      postings: [
        {
          account: { kind: "WALLET", organizationId: org.orgId },
          direction: "DEBIT",
          amountPaise: rupees * RUPEE,
        },
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: rupees * RUPEE,
        },
      ],
    });
  });

export const opened = (
  gatewayPaymentId: string,
  rupees: number,
  over: { id?: string; status?: string; deducted?: number } = {},
) => {
  const disputeId = over.id ?? gatewayId("disp");
  return handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    rupees * RUPEE,
    "INR",
    "goods_not_received",
    over.status ?? "open",
    Math.floor((Date.now() + 5 * DAY) / 1000),
    false,
    {
      phase: "chargeback",
      amountDeductedPaise: over.deducted ?? 0,
      webhookEventId: `evt_${randomUUID()}`,
    },
  ).then((result) => ({ disputeId, result }));
};

export const verdict = (
  disputeId: string,
  status: "won" | "lost" | "closed" | "under_review",
  deductedPaise: number | null,
) =>
  handleDisputeUpdated(
    disputeId,
    status,
    null,
    null,
    deductedPaise,
    "chargeback",
    `evt_${randomUUID()}`,
    "INR",
  );

/** The case with what it holds of the wallet and what its loss still leaves owed, as the pages read both. */
export const caseOf = async (disputeId: string) => {
  const row = await prisma.dispute.findUnique({
    where: { disputeId },
    select: {
      id: true,
      status: true,
      paymentId: true,
      organizationId: true,
      deductedAmountPaise: true,
      organization: {
        select: { billingAccount: { select: { walletBalancePaise: true } } },
      },
    },
  });
  if (!row) return null;
  const { id, organization, ...rest } = row;
  const orgId = row.organizationId;
  const balance = Number(organization?.billingAccount?.walletBalancePaise ?? 0);
  return toPlain({
    ...rest,
    heldPaise: orgId
      ? ((await walletHolds(prisma, orgId, balance)).get(id) ?? 0)
      : 0,
    owedPaise: orgId
      ? ((await readWalletDebt(prisma, orgId)).byDispute.get(disputeId) ?? 0)
      : 0,
  });
};

export const walletOf = async (org: Org) =>
  Number(
    (
      await prisma.billingAccount.findUniqueOrThrow({
        where: { id: org.billingAccountId },
        select: { walletBalancePaise: true },
      })
    ).walletBalancePaise,
  );

/** One journal's lines as `DEBIT ACCOUNT`: paise, balanced by construction of the ledger. */
export async function linesOf(idempotencyKey: string) {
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
}

/** The wallet cache equals the WALLET account, so no drift can freeze it. */
export async function expectWalletAgrees(org: Org) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind: "WALLET", organizationId: org.orgId } },
    select: { direction: true, amountPaise: true },
  });
  const journal = entries.reduce(
    (sum, e) =>
      sum + (e.direction === "CREDIT" ? 1 : -1) * Number(e.amountPaise),
    0,
  );
  expect(await walletOf(org)).toBe(journal);
}

export const bookingAllowed = async (org: Org) => {
  try {
    await assertNoDisputePause(prisma, org.orgId);
    return true;
  } catch (err) {
    expect(err).toMatchObject({ code: "ORG_NOT_OPERATIONAL", httpStatus: 403 });
    return false;
  }
};

export const bellsOf = async (org: { ownerId: string }) =>
  (
    await prisma.notificationOutbox.findMany({
      where: { workflowId: "general-announcement" },
      select: { payload: true, recipients: true },
    })
  )
    .filter((b) => JSON.stringify(b.recipients).includes(org.ownerId))
    .map((b) => (b.payload as { content: string }).content);

export async function paidInvoice(rupees: number) {
  const org = await seedOrg("INVOICE");
  const invoice = await prisma.organizationInvoice.create({
    data: {
      billingAccountId: org.billingAccountId,
      organizationId: org.orgId,
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      status: "OVERDUE",
      issuedAt: new Date(Date.now() - 60 * DAY),
      supplierName: "Familiarise",
      supplierGstin: "29AAAAA0000A1Z5",
      supplierAddress: "1 Platform Road",
      supplierStateCode: "29",
      buyerLegalName: "Org Private Limited",
      buyerAddressLine1: "1 Test Road",
      buyerCity: "Bengaluru",
      buyerPostalCode: "560001",
      buyerCountryCode: "IN",
      buyerStateCode: "29",
      placeOfSupply: "29",
      markedOverdueAt: new Date(Date.now() - 20 * DAY),
      dunningReminderCount: 2,
      lastDunningReminderAt: new Date(Date.now() - 10 * DAY),
      subtotalPaise: rupees * RUPEE,
      totalPaise: rupees * RUPEE,
      dueDate: new Date(Date.now() - 30 * DAY),
    },
    select: { id: true, invoiceNumber: true },
  });
  const pay = async (paise = rupees * RUPEE) => {
    const gatewayPaymentId = gatewayId("pay");
    const outcome = await prisma.$transaction((tx) =>
      applyOrgInvoiceCapture(tx, {
        invoiceId: invoice.id,
        gatewayPaymentId,
        gatewayOrderId: gatewayId("order"),
        capturedPaise: paise,
        captureTime: { kind: "signed_event", at: new Date() },
        notesOrganizationId: org.orgId,
      }),
    );
    return { gatewayPaymentId, kind: outcome.kind };
  };
  const first = await pay();
  expect(first.kind).toBe("PAID");
  return { org, invoice, pay, gatewayPaymentId: first.gatewayPaymentId };
}

export const invoiceState = async (id: string) =>
  toPlain(
    await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        paidAt: true,
        markedOverdueAt: true,
        dunningReminderCount: true,
      },
    }),
  );
