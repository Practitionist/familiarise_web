/**
 * The credit a credit note leaves on a paid invoice pays the organisation's next invoice by itself, on real Postgres:
 * ₹11,800.00 for one refunded extra session. The invoice keeps its total; only what is left to pay falls.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import "./harness-overage-door";
import { runDunning } from "../../../jobs/billing/dunning";
import { issueDraftOrgInvoice } from "../../../lib/payments/billing/create-org-invoice";
import { mintLicenceInvoice } from "../../../lib/payments/billing/licence-invoice";
import { recordBankTransferReceipt } from "../../../lib/payments/billing/org-invoice-settlement";
import { readDisputePause } from "../../../lib/payments/wallet-dispute";
import prisma from "../../../lib/prisma";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { EXTRA_CHARGE, seedOrgChargedSeat } from "../booking/harness-overage";
import { gatewayId } from "../booking/harness-webhook";
import {
  BIG,
  CREDIT,
  credit,
  issue,
  left,
  lose,
  type Paid,
  paidInvoice,
  payByCard,
  raise,
  serializable,
  SMALL,
  standing,
  usesOf,
  voidIt,
  withCredit,
} from "./harness-invoice-credit";
import {
  addressedOrg,
  bill,
  findingsOf,
  refund,
} from "./harness-member-charge";

runAsRegisteredPlatform();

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

  it.each([
    ["issued: it pays its part", false, CREDIT],
    ["held for a purchase order: it takes none", true, 0],
  ])("a licence invoice %s", async (_, requiresPO, taken) => {
    const { billingAccountId } =
      await prisma.organizationInvoice.findFirstOrThrow({
        where: { organizationId: org.orgId },
        select: { billingAccountId: true },
      });
    const contract = await prisma.contract.findFirstOrThrow({
      where: { organizationId: org.orgId },
      select: { id: true },
    });
    const minted = await serializable((tx) =>
      mintLicenceInvoice(tx, {
        org: {
          id: org.orgId,
          slug: "licensed",
          invoiceNumberPrefix: null,
          requiresPO,
          dataResidencyRegion: "IN",
        },
        billingAccountId,
        contractId: contract.id,
        paymentTermsDays: 30,
        lines: [
          { description: "Licence", quantity: 1, unitPricePaise: BIG.before },
        ],
        cycleStart: new Date("2026-11-01T00:00:00Z"),
        cycleEnd: new Date("2026-12-01T00:00:00Z"),
        supplierStateCode: "06",
      }),
    );
    expect(minted.credit?.creditPaise ?? 0).toBe(taken);
    expect(await standing(minted.invoiceId)).toMatchObject({
      status: requiresPO ? "DRAFT" : "ISSUED",
      total: BIG.total,
      toPay: BIG.total - taken,
    });
    expect(await left(org)).toBe(CREDIT - taken);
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
    // The second invoice's first credit is spent; what it has now is newer than the third's.
    const fourth = await issue(org, SMALL);
    expect((await usesOf(fourth)).taken).toMatchObject([
      { invoiceId: third, amountPaise: 100_000 },
      { invoiceId: second, amountPaise: 300_000 },
    ]);
    expect((await standing(fourth)).toPay).toBe(100_000);
  });

  it("takes an invoice's old credit, then another's, before the newer credit of the first", async () => {
    const second = await issue(org, BIG);
    await payByCard(org, second);
    const other = await issue(org, BIG);
    await payByCard(org, other);
    await credit(second, 100_000);
    await credit(other, 500_000);
    await credit(second, 500_000);

    const next = await issue(org, SMALL);
    expect((await usesOf(next)).taken).toMatchObject([
      { invoiceId: second, amountPaise: 100_000 },
      { invoiceId: other, amountPaise: 400_000 },
    ]);
    const after = await issue(org, BIG);
    const rest = [
      { invoiceId: other, amountPaise: 100_000 },
      { invoiceId: second, amountPaise: 500_000 },
    ];
    expect((await usesOf(after)).taken).toMatchObject(rest);
    expect(await left(org)).toBe(0);
    // What a voided invoice gives back is used in the same order again.
    await voidIt(org, after);
    expect((await usesOf(await issue(org, BIG))).taken).toMatchObject(rest);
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

  it("its bank takes the payment back while the next invoice is issued: the credit counts once", async () => {
    for (let round = 0; round < 5; round++) {
      const org = await withCredit();
      const [next] = await Promise.all([
        issue(org, BIG),
        lose(org.sourcePayment, CREDIT),
      ]);
      const used = CREDIT * (await usesOf(next)).taken.length;
      expect((await standing(next)).toPay).toBe(BIG.total - used);
      expect(await standing(org.source)).toMatchObject({
        status: used > 0 ? "ISSUED" : "PAID",
        toPay: used,
      });
      expect(await left(org)).toBe(0);
    }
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
    expect(await usesOf(next)).toEqual({ taken: [], given: [], sent: [] });
    const again = await issue(org, BIG);
    expect((await standing(again)).toPay).toBe(3_820_000);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("a voided one gives credit back to an invoice due again for it: that one is paid, and booking is open again", async () => {
    const org = await withCredit();
    const next = await issue(org, BIG);
    await lose(org.sourcePayment, CREDIT);
    expect(await readDisputePause(prisma, org.orgId)).not.toBeNull();

    await voidIt(org, next);

    expect(await standing(org.source)).toMatchObject({
      status: "PAID",
      toPay: 0,
    });
    expect(await readDisputePause(prisma, org.orgId)).toBeNull();
    expect(await left(org)).toBe(0);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("a voided one of two gives back only its own part: the invoice due again still owes the rest", async () => {
    const org = await withCredit();
    await issue(org, SMALL);
    const next = await issue(org, BIG);
    await lose(org.sourcePayment, CREDIT);
    await voidIt(org, next);
    expect(await standing(org.source)).toMatchObject({
      status: "ISSUED",
      toPay: SMALL.total,
    });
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
    await refunded(100_000);
    await refunded(CREDIT - 300_000);
    const warnings = await prisma.systemEvent.findMany({
      where: {
        organizationId: org.orgId,
        message: { startsWith: "INVOICE_CREDIT_REFUNDED_TWICE" },
      },
      orderBy: { createdAt: "asc" },
      select: { context: true },
    });
    // Each names what its own refund sent, not the sum so far.
    expect(warnings.map((w) => w.context)).toMatchObject([
      { twicePaise: 100_000 },
      { twicePaise: CREDIT - 300_000 },
    ]);
  });
});
