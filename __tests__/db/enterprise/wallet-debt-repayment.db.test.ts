/**
 * An organisation that no longer pays from its wallet owes ₹35,000 because its bank took back an old top-up it had
 * spent. An admin records its bank transfer, on real Postgres: once per bank reference, never more than is owed, with
 * the books and one trail behind it, and its new bookings start again by themselves once nothing is owed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

import "./harness-wallet-doors";
import prisma from "../../../lib/prisma";
import { gatewayId } from "../booking/harness-webhook";
import { post, signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";
import { raceBehindLock, settledValues } from "../seed";

vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).afterCollectorMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).razorpayClientMock(),
);
import { POST } from "../../../app/api/admin/billing-accounts/[billingAccountId]/debt-repayments/route";
import { POST as noteTransfer } from "../../../app/api/admin/organizations/[orgId]/invoices/[invoiceId]/payments/route";
import { readOrgDetail } from "../../../lib/backoffice/org-detail";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { recordBankTransferReceipt } from "../../../lib/payments/billing/org-invoice-settlement";
import { readDisputePause } from "../../../lib/payments/wallet-dispute";
import {
  bellsOf,
  bookingAllowed,
  creditedTopUp,
  linesOf,
  opened,
  paidInvoice,
  RUPEE,
  seedOrg,
  spend,
  verdict,
  walletOf,
} from "./harness-receipt-disputes";

type Org = Awaited<ReturnType<typeof seedOrg>>;
const OWED = 35_000 * RUPEE;
const reference = () => `UTR${gatewayId("bank").replace(/[^A-Za-z0-9]/g, "")}`;

/** ₹50,000 added, ₹35,000 of it spent, the whole top-up lost, and the organisation since billed by invoice. */
async function owingOrg(): Promise<Org> {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 50_000);
  await spend(org, 35_000);
  const { disputeId } = await opened(paid.gatewayPaymentId, 50_000);
  await verdict(disputeId, "lost", 50_000 * RUPEE);
  await prisma.billingAccount.update({
    where: { id: org.billingAccountId },
    data: { fundingSource: "INVOICE" },
  });
  return org;
}

async function record(
  org: Org,
  bankReference: string,
  amountPaise = OWED,
  over: object = { confirm: "APPROVE" },
) {
  const res = await POST(
    post({ amountPaise, bankReference, receivedOn: "2026-12-14", ...over }),
    { params: Promise.resolve({ billingAccountId: org.billingAccountId }) },
  );
  return {
    status: res.status,
    body: (await res.json()) as {
      status?: string;
      code?: string;
      owedAfterPaise?: number;
    },
  };
}
const owed = async (org: Org) =>
  (await readOrgDetail(org.orgId))?.walletDebtPaise;
const trail = (org: Org) =>
  prisma.opsActionLog.findMany({
    where: { targetId: org.billingAccountId },
    orderBy: { createdAt: "asc" },
    select: { actorUserId: true, action: true, before: true, after: true },
  });

let admin: string;
beforeEach(async () => {
  admin = await signInAs("ADMIN");
});

describe("a bank transfer for a lost top-up", () => {
  it("of the ₹35,000 clears it, starts bookings again, tells the organisation, and counts once", async () => {
    const org = await owingOrg();
    expect(await owed(org)).toBe(OWED);
    expect(await bookingAllowed(org)).toBe(false);
    const utr = reference();

    expect(await record(org, utr)).toMatchObject({
      status: 200,
      body: { status: "recorded", owedAfterPaise: 0 },
    });
    // The same reference in small letters is the same transfer.
    expect((await record(org, utr.toLowerCase())).body.status).toBe("replayed");

    expect(await owed(org)).toBe(0);
    expect(await readDisputePause(prisma, org.orgId)).toBeNull();
    expect(await bookingAllowed(org)).toBe(true);
    expect(await walletOf(org)).toBe(0);
    expect(await linesOf(`wallet-debt-repayment:${utr.toUpperCase()}`)).toEqual(
      { "DEBIT CASH": OWED, "CREDIT ORG_RECEIVABLE": OWED },
    );
    expect(await trail(org)).toEqual([
      {
        actorUserId: admin,
        action: "wallet.record-repayment",
        before: { owedPaise: OWED },
        after: expect.objectContaining({
          owedPaise: 0,
          bankReference: utr.toUpperCase(),
          receivedOn: "2026-12-14",
        }),
      },
      expect.objectContaining({ before: { owedPaise: 0 } }),
    ]);
    expect(
      (await bellsOf(org)).filter((b) => b.includes("your bank transfer")),
    ).toEqual([
      "We received your bank transfer of ₹35,000.00 for the wallet top-up your bank took back. Your organisation owes nothing more for it.",
    ]);
    expect(
      await prisma.orgAuditLog.count({
        where: { organizationId: org.orgId, action: "WALLET_DEBT_REPAID" },
      }),
    ).toBe(1);
  });

  it("in two parts keeps the pause until the second", async () => {
    const org = await owingOrg();
    expect((await record(org, reference(), 20_000 * RUPEE)).body).toMatchObject(
      { owedAfterPaise: 15_000 * RUPEE },
    );
    expect(await bookingAllowed(org)).toBe(false);
    await record(org, reference(), 15_000 * RUPEE);
    expect(await bookingAllowed(org)).toBe(true);
    expect((await record(org, reference(), 1)).body.code).toBe("NOTHING_OWED");
  });

  it("is never more than the lost top-up left owed, whatever else is owed", async () => {
    const org = await owingOrg();
    await postLedgerTxn(prisma, {
      idempotencyKey: `overage-restore:${org.orgId}`,
      kind: "OVERAGE_MEMBER",
      postings: [
        {
          account: { kind: "ORG_RECEIVABLE", organizationId: org.orgId },
          direction: "DEBIT",
          amountPaise: 60_000,
        },
        {
          account: { kind: "DISCOUNT" },
          direction: "CREDIT",
          amountPaise: 60_000,
        },
      ],
    });
    expect(await record(org, reference(), OWED + 1)).toMatchObject({
      status: 409,
      body: { code: "EXCEEDS_OWED" },
    });
    await record(org, reference());
    expect(await bookingAllowed(org)).toBe(true);
  });

  it("two transfers of the whole amount sent at once: one is recorded, the other is refused", async () => {
    const org = await owingOrg();
    const { fulfilled } = settledValues(
      await raceBehindLock(
        Prisma.sql`SELECT id FROM "BillingAccount" WHERE id = ${org.billingAccountId}::uuid FOR UPDATE`,
        [() => record(org, reference()), () => record(org, reference())],
      ),
    );
    expect(fulfilled.map((r) => r.body.status ?? r.body.code).sort()).toEqual([
      "NOTHING_OWED",
      "recorded",
    ]);
    expect(await owed(org)).toBe(0);
  });
});

/** An organisation's invoice of ₹1,000 its bank took the payment back for, so it is owed again. */
async function reopenedInvoice() {
  const { org, invoice } = await paidInvoice(1_000);
  await prisma.organizationInvoice.update({
    where: { id: invoice.id },
    data: { status: "ISSUED", paidAt: null },
  });
  await prisma.organizationInvoiceReceipt.updateMany({
    where: { invoiceId: invoice.id },
    data: { returnedPaise: BigInt(1_000 * RUPEE) },
  });
  return { payer: org, invoiceId: invoice.id };
}

describe("a bank reference pays once", () => {
  it("not for a lost top-up and an invoice noted at the same moment", async () => {
    const { payer, invoiceId } = await reopenedInvoice();
    const org = await owingOrg();
    const utr = reference().toUpperCase();
    const onInvoice = async () => {
      const res = await noteTransfer(
        post({
          utr,
          amountPaise: 1_000 * RUPEE,
          receivedOn: "2026-12-14",
        }),
        { params: Promise.resolve({ orgId: payer.orgId, invoiceId }) },
      );
      return res.status;
    };
    const { fulfilled } = settledValues(
      await raceBehindLock(
        Prisma.sql`SELECT i.id FROM "OrganizationInvoice" i, "BillingAccount" b WHERE i.id = ${invoiceId}::uuid AND b.id = ${org.billingAccountId}::uuid FOR UPDATE`,
        [onInvoice, async () => (await record(org, utr)).status],
      ),
    );
    expect(fulfilled.filter((status) => status < 300)).toHaveLength(1);
    expect(fulfilled.filter((status) => status === 409)).toHaveLength(1);
  });

  it("is refused for an account id that is none", async () => {
    const res = await POST(
      post({
        amountPaise: 1,
        bankReference: reference(),
        receivedOn: "2026-12-14",
      }),
      { params: Promise.resolve({ billingAccountId: "not-an-id" }) },
    );
    expect(res.status).toBe(400);
  });

  it("not for another amount, and not for another organisation", async () => {
    const [org, other] = [await owingOrg(), await owingOrg()];
    const utr = reference();
    await record(org, utr, 20_000 * RUPEE);
    expect((await record(org, utr, 10_000 * RUPEE)).body.code).toBe(
      "REFERENCE_REUSED",
    );
    expect((await record(other, utr, 20_000 * RUPEE)).body.code).toBe(
      "REFERENCE_REUSED",
    );
    expect(await owed(other)).toBe(OWED);
  });

  it("not here and on an invoice too, whichever came first", async () => {
    const { payer, invoiceId } = await reopenedInvoice();
    const onInvoice = (utr: string) =>
      prisma.$transaction((tx) =>
        recordBankTransferReceipt(tx, {
          organizationId: payer.orgId,
          invoiceId,
          utr,
          amountPaise: 500 * RUPEE,
          receivedOn: new Date(),
          recordedById: admin,
          actorOrgMembershipId: "__admin_stub_ops",
        }),
      );
    const org = await owingOrg();
    const [first, second] = [reference(), reference()].map((r) =>
      r.toUpperCase(),
    );
    await onInvoice(first);
    expect((await record(org, first)).body.code).toBe("REFERENCE_REUSED");
    await record(org, second);
    await expect(onInvoice(second)).rejects.toMatchObject({
      code: "RECEIPT_DUPLICATE_UTR",
    });
  });
});

it("is refused without the typed word, before it arrives, to staff, and after an old sign-in, leaving nothing behind", async () => {
  const org = await owingOrg();
  const code = async (...args: Parameters<typeof record>) =>
    (await record(...args)).body.code;
  expect(await code(org, reference(), OWED, {})).toBe("CONFIRM_WORD_REQUIRED");
  expect(
    await code(org, reference(), OWED, {
      confirm: "APPROVE",
      receivedOn: "2099-01-01",
    }),
  ).toBe("RECEIVED_IN_FUTURE");
  signedIn.current!.signedInAt = new Date(Date.now() - 16 * 60_000);
  expect(await code(org, reference())).toBe("REAUTH_REQUIRED");
  await signInAs("STAFF");
  expect((await record(org, reference())).status).toBe(403);
  expect(await owed(org)).toBe(OWED);
  expect(await trail(org)).toEqual([]);
});
