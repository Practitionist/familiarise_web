/**
 * The credit a credit note leaves on a paid invoice pays the organisation's next invoice by itself, on real Postgres:
 * ₹11,800.00 for one refunded extra session. The invoice keeps its total; only what is left to pay falls.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import "./harness-overage-door";
import { runDunning } from "../../../jobs/billing/dunning";
import { withSerializableRetry } from "../../../lib/db/serializable-retry";
import {
  createOrgInvoice,
  issueDraftOrgInvoice,
} from "../../../lib/payments/billing/create-org-invoice";
import {
  readCreditUses,
  readUnusedCreditPaise,
  invoiceOutstandingPaise,
} from "../../../lib/payments/billing/invoice-balance";
import {
  applyOrgInvoiceCapture,
  recordBankTransferReceipt,
} from "../../../lib/payments/billing/org-invoice-settlement";
import { voidOrgInvoice } from "../../../lib/payments/billing/org-invoice-void";
import { mintInvoiceRefundCreditNote } from "../../../lib/payments/operations/refund";
import prisma, { type Tx } from "../../../lib/prisma";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { EXTRA_CHARGE, seedOrgChargedSeat } from "../booking/harness-overage";
import { gatewayId } from "../booking/harness-webhook";
import {
  addressedOrg,
  bill,
  findingsOf,
  refund,
} from "./harness-member-charge";
import { opened, verdict } from "./harness-receipt-disputes";

runAsRegisteredPlatform();

const CREDIT = EXTRA_CHARGE;
/** What a manual invoice of this much before GST asks for, and what it asks with it. */
const BIG = { before: 4_237_288, total: 5_000_000 };
const SMALL = { before: 423_729, total: 500_000 };

interface Seat {
  orgId: string;
  userId: string;
  parentId: string;
}
interface Paid extends Seat {
  source: string;
  sourcePayment: string;
}

const serializable = <T>(run: (tx: Tx) => Promise<T>) =>
  withSerializableRetry(() =>
    prisma.$transaction(run, {
      isolationLevel: "Serializable",
      maxWait: 10_000,
      timeout: 15_000,
    }),
  );

/** The organisation pays what an invoice asks for by card. */
async function payByCard({ orgId }: Seat, invoiceId: string) {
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
async function paidInvoice(): Promise<Paid> {
  const seat = await seedOrgChargedSeat("LICENSE", {
    beforeCharge: (s) => addressedOrg(s),
  });
  const source = (await bill(seat)).invoiceId!;
  return { ...seat, source, sourcePayment: await payByCard(seat, source) };
}

/** The booking on that invoice went back, so its credit note leaves all of it as credit. */
async function withCredit(): Promise<Paid> {
  const org = await paidInvoice();
  await refund(org);
  return org;
}

const raise = (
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
const issue = async (org: Seat, { before }: { before: number }) =>
  (await prisma.$transaction((tx) => raise(tx, org, before, true))).invoice.id;

const standing = async (invoiceId: string) => {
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
const left = ({ orgId }: Seat) => readUnusedCreditPaise(prisma, orgId);
const usesOf = async (invoiceId: string) =>
  (await readCreditUses(prisma, [invoiceId]))(invoiceId);
const voidIt = (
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
const credit = (invoiceId: string, amountPaise: number) =>
  prisma.$transaction((tx) =>
    mintInvoiceRefundCreditNote(tx, {
      invoiceId,
      gatewayRefundId: `rfnd_${randomUUID()}`,
      amountPaise,
      reason: "agreed with the organisation",
    }),
  );
const lose = async (gatewayPaymentId: string, paise: number) => {
  const { disputeId } = await opened(gatewayPaymentId, paise / 100);
  await verdict(disputeId, "lost", paise);
};

describe("the next invoice takes the credit", () => {
  let org: Paid;
  beforeEach(async () => {
    org = await withCredit();
  });

  it("₹11,800.00 of credit leaves ₹38,200.00 of a ₹50,000.00 invoice to pay", async () => {
    expect(await left(org)).toBe(CREDIT);
    const next = await issue(org, BIG);
    expect(await standing(next)).toEqual({
      status: "ISSUED",
      total: BIG.total,
      gst: BIG.total - BIG.before,
      toPay: 3_820_000,
    });
    expect((await usesOf(next)).taken).toMatchObject([
      { invoiceId: org.source, amountPaise: CREDIT },
    ]);
    expect(await left(org)).toBe(0);
    // Paying the rest settles it, and nothing in the books is out of place.
    await payByCard(org, next);
    expect(await standing(next)).toMatchObject({ status: "PAID", toPay: 0 });
    expect(await findingsOf(org)).toEqual([]);
  });

  it("a ₹5,000.00 invoice is paid at once, and ₹6,800.00 waits for the one after", async () => {
    const next = await issue(org, SMALL);
    expect(await standing(next)).toMatchObject({ status: "PAID", toPay: 0 });
    expect(
      await prisma.organizationInvoice.findUniqueOrThrow({
        where: { id: next },
        select: { providerPaymentOrderId: true, paidAt: true },
      }),
    ).toEqual({ providerPaymentOrderId: null, paidAt: expect.any(Date) });
    expect(await left(org)).toBe(680_000);
    const after = await issue(org, BIG);
    expect((await standing(after)).toPay).toBe(BIG.total - 680_000);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("a draft takes none until it is issued", async () => {
    const { invoice } = await prisma.$transaction((tx) =>
      raise(tx, org, BIG.before, false),
    );
    expect(await left(org)).toBe(CREDIT);
    expect((await standing(invoice.id)).toPay).toBe(BIG.total);
    const issued = await serializable((tx) =>
      issueDraftOrgInvoice(tx, {
        orgId: org.orgId,
        invoiceId: invoice.id,
        purchaseOrderId: null,
        actorOrgMembershipId: null as never,
      }),
    );
    expect(issued.credit).toMatchObject({
      creditPaise: CREDIT,
      toPayPaise: 3_820_000,
      settled: null,
    });
    expect(await left(org)).toBe(0);
  });

  it("two invoices issued at the same moment never use the same credit", async () => {
    for (let round = 0; round < 3; round++) {
      if (round > 0) org = await withCredit();
      const drafts = await Promise.all(
        [1, 2].map(async () => {
          const { invoice } = await serializable((tx) =>
            raise(tx, org, BIG.before, false),
          );
          return invoice.id;
        }),
      );
      await Promise.all([
        ...drafts.map((invoiceId) =>
          serializable((tx) =>
            issueDraftOrgInvoice(tx, {
              orgId: org.orgId,
              invoiceId,
              purchaseOrderId: null,
              actorOrgMembershipId: null as never,
            }),
          ),
        ),
        // The manual door runs at the default isolation.
        issue(org, BIG),
      ]);
      const uses = await prisma.invoiceCreditUse.findMany({
        where: { organizationId: org.orgId },
        select: { amountPaise: true },
      });
      expect(uses.map((use) => use.amountPaise)).toEqual([CREDIT]);
      expect(await left(org)).toBe(0);
    }
  });

  it("takes the oldest credit first", async () => {
    const second = await issue(org, BIG);
    await payByCard(org, second);
    await credit(second, 200_000);
    await credit(org.source, 1);
    // The first invoice is credited in full, so only the second one left credit.
    const third = await issue(org, SMALL);
    expect((await usesOf(third)).taken).toMatchObject([
      { invoiceId: second, amountPaise: 200_000 },
    ]);
    await payByCard(org, third);
    await credit(third, 100_000);
    await credit(second, 300_000);
    const fourth = await issue(org, SMALL);
    expect((await usesOf(fourth)).taken).toMatchObject([
      { invoiceId: second, amountPaise: 300_000 },
      { invoiceId: third, amountPaise: 100_000 },
    ]);
    expect((await standing(fourth)).toPay).toBe(100_000);
  });

  it("nobody is reminded of an invoice credit paid, and a late one names only what is left", async () => {
    const [covered, late] = [await issue(org, SMALL), await issue(org, BIG)];
    await prisma.organizationInvoice.updateMany({
      where: { organizationId: org.orgId },
      data: { dueDate: new Date(Date.now() - 86_400_000) },
    });
    const owner = await prisma.user.create({
      data: { name: "Owner", email: `o-${randomUUID()}@example.test` },
    });
    await prisma.orgMembership.create({
      data: {
        organizationId: org.orgId,
        userId: owner.id,
        role: "OWNER",
        status: "ACTIVE",
      },
    });
    await runDunning({});
    expect((await standing(covered)).status).toBe("PAID");
    expect((await standing(late)).status).toBe("OVERDUE");
    const bells = await prisma.notificationOutbox.findMany({
      where: { workflowId: "org-invoice-overdue" },
      select: { entityRef: true, payload: true },
    });
    const mine = bells.filter(
      (bell) =>
        bell.entityRef === `orgInvoice:${late}` ||
        bell.entityRef === `orgInvoice:${covered}`,
    );
    expect(mine).toEqual([
      {
        entityRef: `orgInvoice:${late}`,
        payload: expect.objectContaining({
          amount: "₹43,200.00",
          total: "₹50,000.00",
        }),
      },
    ]);
  });
});

it("the monthly invoice credit covers: its extra charge is charged and its held earnings are let go", async () => {
  const seat = await seedOrgChargedSeat("LICENSE", {
    beforeCharge: (s) => addressedOrg(s),
  });
  const manual = await issue(seat, BIG);
  await payByCard(seat, manual);
  await credit(manual, CREDIT);
  const { id: earningId } = await prisma.organizationEarnings.create({
    data: {
      organizationId: seat.orgId,
      paymentId: seat.chargeId,
      grossAmountPaise: EXTRA_CHARGE,
      platformFeePaise: 0,
      orgSharePaise: EXTRA_CHARGE,
      expertSharePaise: 0,
      status: "PENDING_TRUST",
    },
    select: { id: true },
  });

  const { invoiceId, totalPaise } = await bill(seat);
  expect(totalPaise).toBe(EXTRA_CHARGE);
  expect(await standing(invoiceId!)).toMatchObject({
    status: "PAID",
    total: EXTRA_CHARGE,
    toPay: 0,
  });
  expect(await left(seat)).toBe(0);
  expect(
    await prisma.overageEvent.findUniqueOrThrow({
      where: { id: seat.eventId },
      select: { chargeStatus: true },
    }),
  ).toEqual({ chargeStatus: "CHARGED" });
  expect(
    await prisma.organizationEarnings.findUniqueOrThrow({
      where: { id: earningId },
      select: { status: true },
    }),
  ).toEqual({ status: "PENDING" });
});

describe("when an invoice that gave or took credit changes", () => {
  it("one its bank reopened owes the credit a later invoice used", async () => {
    const org = await withCredit();
    const next = await issue(org, BIG);
    await lose(org.sourcePayment, CREDIT);
    // The note took ₹11,800.00 off it, the bank took the payment, and the next invoice used that credit.
    expect(await standing(org.source)).toMatchObject({
      status: "ISSUED",
      toPay: CREDIT,
    });
    expect((await standing(next)).toPay).toBe(3_820_000);
    await expect(voidIt(org, org.source)).rejects.toMatchObject({
      code: "INVOICE_CREDIT_USED_ELSEWHERE",
    });
    await payByCard(org, org.source);
    expect(await left(org)).toBe(0);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("one its bank took back is not due again while its own credit is unused", async () => {
    const org = await withCredit();
    await lose(org.sourcePayment, CREDIT);
    expect(await standing(org.source)).toMatchObject({
      status: "PAID",
      toPay: 0,
    });
    expect(await left(org)).toBe(0);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("one that is due again takes other unused credit", async () => {
    const org = await paidInvoice();
    const second = await issue(org, SMALL);
    await payByCard(org, second);
    await credit(second, 300_000);
    await lose(org.sourcePayment, CREDIT);
    expect(await standing(org.source)).toMatchObject({
      status: "ISSUED",
      toPay: CREDIT - 300_000,
    });
    expect(await left(org)).toBe(0);
  });

  it("a voided one gives its credit back", async () => {
    const org = await withCredit();
    const next = await issue(org, BIG);
    await voidIt(org, next);
    expect(await standing(next)).toMatchObject({ status: "VOID", toPay: 0 });
    expect(await left(org)).toBe(CREDIT);
    expect(await usesOf(next)).toEqual({ taken: [], given: [] });
    const again = await issue(org, BIG);
    expect((await standing(again)).toPay).toBe(3_820_000);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("a monthly invoice voided to be billed again: the next one takes the credit once more", async () => {
    const seat = await seedOrgChargedSeat("LICENSE", {
      beforeCharge: (s) => addressedOrg(s),
    });
    const manual = await issue(seat, BIG);
    await payByCard(seat, manual);
    await credit(manual, 500_000);
    const first = (await bill(seat)).invoiceId!;
    expect((await standing(first)).toPay).toBe(CREDIT - 500_000);
    await voidIt(seat, first, "REBILL");
    expect(await left(seat)).toBe(500_000);
    const again = (await bill(seat)).invoiceId!;
    expect(await standing(again)).toMatchObject({
      status: "ISSUED",
      total: CREDIT,
      toPay: CREDIT - 500_000,
    });
    expect(await left(seat)).toBe(0);
  });

  it("one with a part paid by bank transfer as well is still refused a void", async () => {
    const org = await withCredit();
    const next = await issue(org, BIG);
    await prisma.$transaction((tx) =>
      recordBankTransferReceipt(tx, {
        organizationId: org.orgId,
        invoiceId: next,
        utr: `UTR${randomUUID().slice(0, 8)}`,
        amountPaise: 1_000_000,
        receivedOn: new Date("2026-12-14T00:00:00Z"),
        recordedById: org.userId,
        actorOrgMembershipId: null as never,
      }),
    );
    await expect(voidIt(org, next)).rejects.toMatchObject({
      code: "INVOICE_PART_PAID_USE_REFUND",
    });
  });

  it("a credit note on the invoice that took it leaves that much for the next one", async () => {
    const org = await withCredit();
    const next = await issue(org, BIG);
    await credit(next, 1_000_000);
    expect((await standing(next)).toPay).toBe(2_820_000);
    await payByCard(org, next);
    await credit(next, 500_000);
    expect(await left(org)).toBe(500_000);
  });

  it("money the gateway sent back is not credit, and a refund of what credit already paid is named for a person", async () => {
    const org = await paidInvoice();
    const refunded = async (paise: number) =>
      handleRefundCreated(
        gatewayId("rfnd"),
        `order_${randomUUID()}`,
        paise,
        "INR",
        "processed",
        org.sourcePayment,
      );
    await refunded(200_000);
    expect(await left(org)).toBe(0);
    await refund(org);
    const creditPaise = await left(org);
    expect(creditPaise).toBe(CREDIT - 200_000);
    await issue(org, BIG);
    await refunded(CREDIT - 200_000);
    expect(
      await prisma.systemEvent.count({
        where: {
          organizationId: org.orgId,
          message: { startsWith: "INVOICE_CREDIT_REFUNDED_TWICE" },
        },
      }),
    ).toBe(1);
  });
});
