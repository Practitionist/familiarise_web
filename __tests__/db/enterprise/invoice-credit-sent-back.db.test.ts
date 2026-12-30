/**
 * Credit no next invoice will use is sent back by staff, on real Postgres: ₹6,800.00 left when the organisation closes
 * or stops paying by invoice is one item for a person, less what it still owes on invoices, until the bank transfer is
 * recorded once by its reference.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";

import { payer } from "./harness-overage-door";
import { POST } from "../../../app/api/admin/invoice-credits/route";
import { POST as changeStatus } from "../../../app/api/admin/organizations/[orgId]/verify/route";
import { GET as invoiceDetail } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { refundNeedsSchema } from "../../../components/dashboard/backoffice/refunds/refund-needs";
import { readUnusedOrgCreditItems } from "../../../lib/backoffice/fee-credits";
import { largeActionAmountPaise } from "../../../lib/backoffice/large-action-digest";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { readOrgSection } from "../../../lib/backoffice/org-sections";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { seedUser } from "../seed";
import {
  bellsOf,
  BIG,
  CREDIT,
  credit,
  emailsOf,
  gatewayRefunds,
  issue,
  left,
  lose,
  ownerOf,
  type Paid,
  payByCard,
  raise,
  type Seat,
  serializable,
  SMALL,
  standing,
  voidIt,
  withCredit,
} from "./harness-invoice-credit";
import { findingsOf } from "./harness-member-charge";
import { bookingAllowed, linesOf } from "./harness-receipt-disputes";

runAsRegisteredPlatform();
// An admin has a budget of money actions, so each case has its own.
beforeEach(async () => {
  payer.adminId = (await seedUser("ADMIN")).userId;
});

const LEFT = 680_000;
const utr = () =>
  `UTR${randomUUID().replaceAll("-", "").slice(0, 12)}`.toUpperCase();

/** What staff see for this organisation, as the screen parses the list. */
const listed = async ({ orgId }: Seat) =>
  refundNeedsSchema
    .parse({ items: JSON.parse(JSON.stringify(await readRefundNeedsHuman())) })
    .items.flatMap(({ orgCredit, message }) =>
      orgCredit?.organizationId === orgId
        ? [{ paise: orgCredit.amountPaise, message }]
        : [],
    );

const call = async (
  door: typeof POST,
  orgId: string,
  body: Record<string, unknown>,
) => {
  const res = await door(
    new NextRequest("https://x.test/api/admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ orgId }) },
  );
  return { status: res.status, body: await res.json() };
};

const send = (
  { orgId }: Seat,
  amountPaise: number,
  bankReference = utr(),
  over: Record<string, unknown> = {},
) =>
  call(POST, orgId, {
    organizationId: orgId,
    amountPaise,
    bankReference,
    sentOn: "2026-12-01",
    reason: "Sent from our bank account",
    ...over,
  });

const payBy = ({ orgId }: Seat, fundingSource: "WALLET" | "INVOICE") =>
  prisma.billingAccount.updateMany({
    where: { ownerOrgId: orgId },
    data: { fundingSource },
  });
const close = ({ orgId }: Seat) =>
  prisma.organization.update({
    where: { id: orgId },
    data: { status: "DEACTIVATED" },
  });

/** ₹11,800.00 of credit, of which a ₹5,000.00 invoice used its part. */
async function withSomeLeft(): Promise<Paid> {
  const org = await withCredit();
  await issue(org, SMALL);
  expect(await left(org)).toBe(LEFT);
  return org;
}

describe("₹6,800.00 of credit with no next invoice", () => {
  let org: Paid;
  beforeEach(async () => {
    org = await withSomeLeft();
  });

  it("is one item once the organisation closes, and one recorded transfer ends it", async () => {
    expect(await listed(org)).toEqual([]);
    const owner = await ownerOf(org);
    await close(org);
    const { name } = await prisma.organization.findUniqueOrThrow({
      where: { id: org.orgId },
      select: { name: true },
    });
    expect(await listed(org)).toEqual([
      {
        paise: LEFT,
        message: `We owe ${name} ₹6,800.00: credit from its invoices that no next invoice will use, because it is closed. Send it by bank transfer, then press I sent it.`,
      },
    ]);

    const reference = utr();
    expect(await send(org, LEFT, reference.toLowerCase())).toMatchObject({
      status: 200,
      body: { status: "recorded", toSendPaise: 0 },
    });
    expect(await left(org)).toBe(0);
    expect(await listed(org)).toEqual([]);
    expect(
      await linesOf(`invoice-credit-sent:${org.orgId}:${reference}`),
    ).toEqual({ "DEBIT ORG_RECEIVABLE": LEFT, "CREDIT CASH": LEFT });
    expect(await findingsOf(org)).toEqual([]);

    // The same reference again changes nothing, and it can't stand for another amount.
    expect((await send(org, LEFT, reference)).body.status).toBe("replayed");
    expect(await send(org, LEFT - 1, reference)).toMatchObject({
      status: 409,
      body: { code: "REFERENCE_REUSED" },
    });
    expect((await send(org, 1)).body.code).toBe("NOTHING_TO_SEND");

    // Its people are told once, on a page they can still open.
    expect(await bellsOf(owner)).toEqual([
      {
        title: "We sent your credit back",
        content: `We sent your organisation ₹6,800.00 by bank transfer, reference ${reference}: credit from its invoices that no next invoice will use.`,
        linkUrl: expect.stringMatching(/\/dashboard$/),
      },
    ]);
    const [email] = await emailsOf(owner);
    expect(email.subject).toBe(`We sent ${name} its credit back`);

    // Both sides' pages say so on the invoice the credit came from.
    const creditSent = [{ amountPaise: LEFT, reference, sentOn: "2026-12-01" }];
    const page = await invoiceDetail(new NextRequest("http://x/i"), {
      params: Promise.resolve({ orgId: org.orgId, invoiceId: org.source }),
    });
    expect((await page.json()).invoice).toMatchObject({
      creditSent,
      creditGiven: [expect.objectContaining({ amountPaise: SMALL.total })],
    });
    const { rows } = await readOrgSection(org.orgId, "invoices");
    expect(rows.find((r) => r.id === org.source)).toMatchObject({ creditSent });
  });

  it("can be sent in parts, never a paisa more than is left, never on a day to come", async () => {
    await payBy(org, "WALLET");
    expect(await send(org, LEFT + 1)).toMatchObject({
      status: 409,
      body: { code: "EXCEEDS_CREDIT" },
    });
    const future = new Date(Date.now() + 3 * 86_400_000);
    const sentOn = future.toISOString().slice(0, 10);
    expect((await send(org, LEFT, utr(), { sentOn })).body.code).toBe(
      "SENT_IN_FUTURE",
    );
    expect(await left(org)).toBe(LEFT);
    await send(org, 180_000);
    expect(await listed(org)).toMatchObject([{ paise: 500_000 }]);
    await send(org, 500_000);
    expect(await listed(org)).toEqual([]);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("the database keeps each use either a later invoice or a transfer", async () => {
    const use = {
      organizationId: org.orgId,
      sourceInvoiceId: org.source,
      amountPaise: 1,
    };
    const transfer = {
      transferReference: utr(),
      transferredOn: new Date("2026-12-01T00:00:00Z"),
    };
    const { targetInvoiceId } = await prisma.invoiceCreditUse.findFirstOrThrow({
      where: { sourceInvoiceId: org.source },
    });
    const create = (over: object) =>
      prisma.invoiceCreditUse.create({ data: { ...use, ...over } });
    await expect(create({})).rejects.toThrow(/invoice_or_transfer/);
    await expect(create({ targetInvoiceId, ...transfer })).rejects.toThrow(
      /invoice_or_transfer/,
    );
  });

  it("goes when the organisation pays by invoice again, and its next invoice uses it", async () => {
    await payBy(org, "WALLET");
    expect(await listed(org)).toMatchObject([
      {
        paise: LEFT,
        message: expect.stringContaining("it no longer pays by invoice"),
      },
    ]);
    await payBy(org, "INVOICE");
    expect(await listed(org)).toEqual([]);
    expect((await standing(await issue(org, BIG))).toPay).toBe(
      BIG.total - LEFT,
    );
  });

  it("a transfer recorded while an invoice is issued never spends the same credit twice", async () => {
    for (let round = 0; round < 6; round += 1) {
      if (round > 0) org = await withSomeLeft();
      const [transfer, issued] = await Promise.all([
        send(org, LEFT),
        serializable((tx) => raise(tx, org, BIG.before, true)),
      ]);
      const recorded = transfer.status === 200;
      const { toPay } = await standing(issued.invoice.id);
      expect(toPay).toBe(BIG.total - (recorded ? 0 : LEFT));
      expect(await left(org)).toBe(0);
      expect(await findingsOf(org)).toEqual([]);
    }
  });
});

describe("credit pays the organisation's own open invoices first", () => {
  /** Credit that came after an invoice of ₹50,000.00 of which ₹5,000.00 is still open. */
  async function withOneOpen() {
    const org = await withCredit();
    const open = await issue(org, BIG);
    await credit(open, BIG.total - CREDIT - SMALL.total);
    const later = await issue(org, SMALL);
    await payByCard(org, later);
    await credit(later, SMALL.total);
    const last = await issue(org, { before: SMALL.before });
    await credit(last, 180_000);
    return { org, open };
  }

  /** A second paid invoice's note makes ₹6,800.00 of credit in all. */
  async function withLeft(org: Paid) {
    const paid = await issue(org, BIG);
    await payByCard(org, paid);
    await credit(paid, LEFT - (await left(org)));
    expect(await left(org)).toBe(LEFT);
  }

  /** An admin closes the organisation on its page. */
  const deactivate = async ({ orgId }: Seat) =>
    (
      await call(changeStatus as typeof POST, orgId, {
        action: "DEACTIVATE",
        reason: "They asked us to close it",
      })
    ).status;

  it("₹5,000.00 is open, so staff are asked for the rest; recording it pays the invoice", async () => {
    const { org, open } = await withOneOpen();
    expect((await standing(open)).toPay).toBe(SMALL.total);
    await withLeft(org);
    await payBy(org, "WALLET");
    const [item] = await listed(org);
    expect(item.paise).toBe(180_000);
    expect(item.message).toContain(
      "Its credit pays the ₹5,000.00 it still owes on invoices first, when you record this.",
    );
    expect((await send(org, 180_001)).body.code).toBe("EXCEEDS_CREDIT");
    expect((await standing(open)).toPay).toBe(SMALL.total);
    expect((await send(org, 180_000)).status).toBe(200);
    expect(await standing(open)).toMatchObject({ status: "PAID", toPay: 0 });
    expect(await left(org)).toBe(0);
    expect(await listed(org)).toEqual([]);
  });

  it("closing the organisation pays it at once, and the item asks for the same", async () => {
    const { org, open } = await withOneOpen();
    await withLeft(org);
    const owner = await ownerOf(org);
    expect(await deactivate(org)).toBe(200);
    expect(await standing(open)).toMatchObject({ status: "PAID", toPay: 0 });
    expect(await left(org)).toBe(180_000);
    expect(await listed(org)).toMatchObject([{ paise: 180_000 }]);
    // A closed organisation's pages answer 404, so the receipt opens the reader's own dashboard.
    expect(
      (await bellsOf(owner)).map((b) => "dashboardUrl" in b && b.dashboardUrl),
    ).toEqual([expect.stringMatching(/\/dashboard$/)]);
  });

  it("closed while staff open the list: the item still asks for ₹1,800.00, never the ₹6,800.00 of before", async () => {
    const { org } = await withOneOpen();
    await withLeft(org);
    await payBy(org, "WALLET");
    let closing: Promise<number> | null = null;
    const meanwhile = prisma.$extends({
      query: {
        organizationInvoice: {
          async findMany({ args, query }) {
            if (args.where?.organizationId === org.orgId) {
              closing ??= deactivate(org);
              await closing;
            }
            return query(args);
          },
        },
      },
    });
    const items = await readUnusedOrgCreditItems(
      meanwhile as unknown as typeof prisma,
    );
    expect(await closing).toBe(200);
    expect(
      items.find((i) => i.orgCredit.organizationId === org.orgId)?.orgCredit,
    ).toMatchObject({ amountPaise: 180_000 });
  });
});

it("a transfer recorded twice is one line of the day's large actions, and so is a returned bank fee", async () => {
  const org = await withCredit();
  await payBy(org, "WALLET");
  const reference = utr();
  for (const status of ["recorded", "replayed"]) {
    const sent = await send(org, CREDIT, reference, { confirm: "PAY" });
    expect(sent.body.status).toBe(status);
  }
  const rows = await prisma.opsActionLog.findMany({
    where: { action: "invoiceCredit.sent", targetId: org.orgId },
    orderBy: { createdAt: "asc" },
    select: { action: true, before: true, after: true },
  });
  expect(rows.map(largeActionAmountPaise)).toEqual([CREDIT, null]);
  expect(
    rows.map((row) =>
      largeActionAmountPaise({ ...row, action: "disputeFeeCredit.sent" }),
    ),
  ).toEqual([CREDIT, null]);
});

it("an invoice whose credit was sent back is due again when its bank takes the payment, and can't be cancelled", async () => {
  const org = await withCredit();
  await close(org);
  expect((await send(org, CREDIT)).status).toBe(400);
  await send(org, CREDIT, utr(), { confirm: "PAY" });
  await lose(org.sourcePayment, CREDIT);
  expect(await standing(org.source)).toMatchObject({
    status: "ISSUED",
    toPay: CREDIT,
  });
  await expect(voidIt(org, org.source)).rejects.toMatchObject({
    code: "INVOICE_CREDIT_USED_ELSEWHERE",
    message:
      "Credit from this invoice was already sent back by bank transfer, so it can't be cancelled.",
  });
  // A payment the bank took back does pause new bookings.
  expect(await bookingAllowed({ orgId: org.orgId, billingAccountId: "" })).toBe(
    false,
  );
});

it("credit sent back and then refunded by the gateway is due again, once, and pauses no booking", async () => {
  const org = await withCredit();
  await payBy(org, "WALLET");
  const owner = await ownerOf(org);
  await send(org, CREDIT, utr(), { confirm: "PAY" });
  const again = await gatewayRefunds(org.sourcePayment, CREDIT);
  await again();
  expect(await standing(org.source)).toMatchObject({
    status: "ISSUED",
    toPay: CREDIT,
  });
  const bells = await bellsOf(owner);
  expect(bells).toHaveLength(2);
  expect(bells[1].content).toBe(
    "By mistake, we refunded ₹11,800.00 of your payment for it after that money had already gone back to you by bank transfer. So that amount is due again.",
  );
  expect(await bookingAllowed({ orgId: org.orgId, billingAccountId: "" })).toBe(
    true,
  );
});
