/**
 * The payee changes bank account while a payout is on its way to the old one, on real Postgres and both rails. Money
 * that lands there counts as paid and is never sent twice; money the bank sends back goes once to the account they use
 * now, after that account's wait. The payee and staff read which account it was, and the bank's reference.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { readPayoutDetail } from "../../../lib/api/operators/payout-detail";
import { derivePayoutPresentation } from "../../../lib/dashboard/earnings-state";
import { buildExpertEarningsPayload } from "../../../lib/data/expert-earnings-analytics";
import { readExpertPayoutDetail } from "../../../lib/data/expert-payout-detail";
import { readOrgPayout } from "../../../lib/data/org-payouts";
import {
  createOrgPayoutBatch,
  processOrgPayout,
} from "../../../lib/payments/payouts/org-payout-service";
import {
  createPayoutBatch,
  mintTransientRetries,
} from "../../../lib/payments/payouts/payout-service";
import { GET as staffList } from "../../../app/api/admin/org-payouts/route";
import { handleRazorpayPayoutWebhook } from "../../../app/api/webhooks/utils";
import { orgPayoutListPageSchema } from "../../../lib/backoffice/money-list-schemas";
import { seedOrg } from "../enterprise/harness-receipt-disputes";
import { HOUR_MS } from "./harness";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  approvedOrgPayout,
  bellMessageFor,
  deliverCompletion,
  deliverFailure,
  mintApproved,
  payoutOf,
  seedPayee,
  seedReadyEarning,
  seedReadyOrgShare,
  seedVerifiedAccount,
  send,
  sentPayout,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).opsAdminAuthMock(),
);

const PAID = 800_000;
const { createPayout } = razorpayX;

payoutDoublesForSuite();
openPayoutControlsForSuite();
beforeAll(() => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
});
afterAll(() => {
  delete process.env.ENABLE_LIVE_PAYOUTS;
});

/** ₹8,000 sent to the account ending 1111, then the expert makes one ending 2222 their account; it waits 48 hours. */
async function sentThenSwitched() {
  const sent = await sentPayout(PAID, createPayout);
  await prisma.payoutAccount.update({
    where: { id: sent.account.id },
    data: { accountNumberLast4: "1111" },
  });
  const current = await seedVerifiedAccount(sent.host.expertProfileId);
  await prisma.payoutAccount.update({
    where: { id: current.id },
    data: {
      accountNumberLast4: "2222",
      payoutsAllowedFromAt: new Date(Date.now() + 48 * HOUR_MS),
    },
  });
  return { ...sent, cp: sent.host.expertProfileId, current };
}

const waitOver = (accountId: string) =>
  prisma.payoutAccount.update({
    where: { id: accountId },
    data: { payoutsAllowedFromAt: new Date(Date.now() - HOUR_MS) },
  });

/** The payout's line in the expert's list. */
async function rowLine(cp: string, payoutId: string) {
  const { payouts } = await buildExpertEarningsPayload(cp);
  const row = payouts.find((p) => p.id === payoutId);
  if (!row) throw new Error("the payout is not in the list");
  return derivePayoutPresentation(row).line;
}

/** Whether the staff page says the payout's money still waits for a later one. */
const staffSaysItWaits = async (payoutId: string) =>
  (await readPayoutDetail(payoutId, { seesNames: false }))?.moneyWaiting;

/** Nothing is minted while the current account waits; after it one payout of ₹8,000 goes there, and no second. */
async function goesOnceToTheCurrentAccount(cp: string, currentId: string) {
  expect(await createPayoutBatch([cp])).toMatchObject({ minted: 0 });
  await waitOver(currentId);
  const next = await mintApproved(cp);
  expect(Number(next.amountPaise)).toBe(PAID);
  expect(next.payoutAccountId).toBe(currentId);
  await send(next.id, createPayout);
  expect(await createPayoutBatch([cp])).toMatchObject({ minted: 0 });
}

it("₹8,000 that lands in the earlier account is paid, once, and both sides read which account and the bank's reference", async () => {
  const { cp, current, payout, providerPayoutId } = await sentThenSwitched();
  expect(await rowLine(cp, payout.id)).toMatch(
    /the account you had before, ending 1111.*if the bank sends it back, we pay your current account/i,
  );

  await deliverCompletion(providerPayoutId);

  const { status, gatewayUtr } = await payoutOf(payout.id);
  expect(status).toBe("COMPLETED");
  expect(await rowLine(cp, payout.id)).toMatch(
    new RegExp(
      `^Paid .* to the account you had before, ending 1111 · UTR ${gatewayUtr}$`,
    ),
  );
  expect(
    await readExpertPayoutDetail({ payoutId: payout.id, expertProfileId: cp }),
  ).toMatchObject({ utr: gatewayUtr, earlierAccount: { last4: "1111" } });
  expect(
    (await readPayoutDetail(payout.id, { seesNames: false }))?.account,
  ).toMatchObject({ last4: "1111", isCurrent: false });

  await waitOver(current.id);
  expect(await createPayoutBatch([cp])).toMatchObject({ minted: 0 });
  expect(createPayout).toHaveBeenCalledTimes(1);
});

it("₹8,000 the earlier account's bank sends back after it was paid goes once to the current account", async () => {
  const { cp, account, current, payout, providerPayoutId } =
    await sentThenSwitched();
  await deliverCompletion(providerPayoutId);
  await deliverFailure(providerPayoutId, { code: null }, "reversed");

  const accounts = await prisma.payoutAccount.findMany({
    where: { id: { in: [account.id, current.id] } },
    select: { id: true, payoutsFrozenAt: true },
  });
  const frozenAt = (id: string) =>
    accounts.find((a) => a.id === id)?.payoutsFrozenAt;
  expect(frozenAt(account.id)).toBeInstanceOf(Date);
  expect(frozenAt(current.id)).toBeNull();
  const words =
    "The bank sent back your payout of ₹8,000. The money is safe in your balance. We'll send it to your current account with the next weekly payout that account can take.";
  expect(await bellMessageFor(payout.id)).toEqual([words]);
  expect(await rowLine(cp, payout.id)).toBe(words);
  expect(await staffSaysItWaits(payout.id)).toBe(true);

  await goesOnceToTheCurrentAccount(cp, current.id);
  // The money moved on, so the row promises nothing more.
  expect(await rowLine(cp, payout.id)).toBe(
    "The bank sent back your payout of ₹8,000.",
  );
  expect(await staffSaysItWaits(payout.id)).toBe(false);
});

it("says a payout RazorpayX still queues is waiting to be sent to the earlier account, not on its way", async () => {
  const { cp, payout, providerPayoutId } = await sentThenSwitched();
  await prisma.expertPayout.update({
    where: { id: payout.id },
    data: { gatewayStatus: null },
  });
  await handleRazorpayPayoutWebhook("payout.queued", {
    id: providerPayoutId,
    status: "queued",
  });

  expect(await rowLine(cp, payout.id)).toBe(
    "Approved and waiting to be sent to the account you had before, ending 1111. If the bank sends it back, we pay your current account.",
  );
});

it("a payout made with no account recorded goes to the one in use, which its refusal asks the expert to check", async () => {
  const { host, buyer, account } = await seedPayee();
  const cp = host.expertProfileId;
  await seedReadyEarning(cp, buyer.userId, PAID);
  const payout = await mintApproved(cp);
  await prisma.expertPayout.update({
    where: { id: payout.id },
    data: { payoutAccountId: null },
  });
  const providerPayoutId = await send(payout.id, createPayout);
  expect((await payoutOf(payout.id)).payoutAccountId).toBe(account.id);
  expect(await rowLine(cp, payout.id)).not.toMatch(/had before/);

  await deliverFailure(providerPayoutId, { code: "bank_account_closed" });

  const [message] = await bellMessageFor(payout.id);
  expect(message).toMatch(/Please check your bank account/);
  expect(await rowLine(cp, payout.id)).toBe(message);
});

it.each([
  ["a closed account", "bank_account_closed", /the bank said: account closed/],
  ["a bank outage", "beneficiary_bank_offline", /a temporary problem/],
])(
  "₹8,000 refused before it was paid for %s goes once to the current account, never again to the earlier one",
  async (_why, code, first) => {
    const { cp, current, payout, providerPayoutId } = await sentThenSwitched();
    await deliverFailure(providerPayoutId, { code });
    await prisma.expertPayout.update({
      where: { id: payout.id },
      data: { failedAt: new Date(Date.now() - 7 * HOUR_MS) },
    });

    const [message] = await bellMessageFor(payout.id);
    expect(message).toMatch(first);
    expect(message).toMatch(/We'll send it to your current account/);
    expect(message).not.toMatch(/verify it again/);
    expect(await rowLine(cp, payout.id)).toBe(message);

    await mintTransientRetries({ limit: 50 });
    expect(
      await prisma.expertPayout.count({
        where: { retryOfPayoutId: payout.id },
      }),
    ).toBe(0);
    await goesOnceToTheCurrentAccount(cp, current.id);
  },
);

/** An organisation's ₹8,000 sent to one bank account, which it then replaced with another that is verified. */
async function orgSentThenReplaced() {
  const { orgId } = await seedOrg("WALLET");
  const { host } = await seedPayee();
  await seedReadyOrgShare(orgId, host.expertProfileId, PAID);
  const payoutId = await approvedOrgPayout(orgId);
  const gatewayPayoutId = `pout_org_${payoutId}`;
  createPayout.mockResolvedValueOnce({
    id: gatewayPayoutId,
    status: "processing",
  });
  await processOrgPayout(payoutId);
  await prisma.organizationPayoutAccount.update({
    where: { organizationId: orgId },
    data: {
      razorpayFundAccountId: `fa_dbtier_new_${orgId}`,
      accountNumberLast4: "2222",
      payoutsAllowedFromAt: new Date(Date.now() - HOUR_MS),
    },
  });
  const report = (status: "processed" | "reversed") =>
    handleRazorpayPayoutWebhook(`payout.${status}`, {
      id: gatewayPayoutId,
      status,
      ...(status === "processed" ? { utr: "UTR-ORG-1" } : {}),
    });
  const page = () =>
    readOrgPayout(orgId, payoutId, {
      id: "00000000-0000-7000-8000-000000000000",
      role: "OWNER",
    });
  /** The same payout in the staff list. */
  const listed = async () => {
    const res = await staffList(
      new NextRequest(`https://x.test/api/admin/org-payouts?orgId=${orgId}`),
    );
    const { payouts } = orgPayoutListPageSchema.parse(await res.json());
    return payouts.find((p) => p.id === payoutId);
  };
  return { orgId, payoutId, report, page, listed };
}

it("an organisation's ₹8,000 that lands in its earlier account is paid, with the bank's reference", async () => {
  const { orgId, report, page } = await orgSentThenReplaced();
  await report("processed");

  expect(await page()).toMatchObject({
    status: "COMPLETED",
    utr: "UTR-ORG-1",
    earlierAccount: true,
    bank: null,
  });
  expect(
    await prisma.organizationEarnings.count({
      where: { organizationId: orgId, status: "READY" },
    }),
  ).toBe(0);
});

it("an organisation's ₹8,000 the earlier bank sends back leaves the current account payable and joins one new payout", async () => {
  const { orgId, payoutId, report, page, listed } = await orgSentThenReplaced();
  await report("processed");
  await report("reversed");

  expect(await page()).toMatchObject({
    status: "REVERSED",
    utr: null,
    earlierAccount: true,
    moneyWaiting: true,
  });
  expect(await listed()).toMatchObject({ moneyWaiting: true });
  expect(
    await prisma.organizationPayoutAccount.findUniqueOrThrow({
      where: { organizationId: orgId },
      select: { status: true },
    }),
  ).toEqual({ status: "VERIFIED" });

  const next = await createOrgPayoutBatch(
    orgId,
    new Date(Date.now() - 24 * HOUR_MS),
    new Date(Date.now() + 25 * HOUR_MS),
  );
  expect(next.payoutId).not.toBe(payoutId);
  expect(
    await prisma.organizationPayout.findUniqueOrThrow({
      where: { id: next.payoutId },
      select: { netPayoutPaise: true },
    }),
  ).toMatchObject({ netPayoutPaise: PAID });
  // The old payout promises nothing more once its money is in another.
  expect(await page()).toMatchObject({ moneyWaiting: false });
  expect(await listed()).toMatchObject({ moneyWaiting: false });
  // All of it is in that one payout: nothing is left for another.
  expect(
    await prisma.organizationEarnings.count({
      where: { organizationId: orgId, status: "READY" },
    }),
  ).toBe(0);
});
