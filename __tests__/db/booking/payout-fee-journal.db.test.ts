/**
 * RazorpayX's fee and GST on a payout, on real Postgres (#2992 entry 1): RazorpayX deducts both from the
 * balance beside the payout amount, so a processed payout books Dr GATEWAY_FEE / Dr GST_INPUT_CREDIT /
 * Cr CASH once, whichever of the webhook and the status read sees it first, and a reversal, which credits
 * the fee back, books the mirror once.
 */
// First: the payout doubles must be registered before any module below loads.
import { expect, it } from "vitest";
import "./harness-payout-mock-setup";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { openPayoutControlsForSuite } from "./harness-payout-controls";

import { handleRazorpayPayoutWebhook } from "../../../app/api/webhooks/utils";
import { recordStatusRead } from "../../../lib/payments/payouts/gateway-payout-status";
import {
  payoutFeeKey,
  payoutFeeReversalKey,
} from "../../../lib/payments/ledger/payout-fee";
import { sentPayout } from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";

payoutDoublesForSuite();
openPayoutControlsForSuite();

// ₹5 fee and ₹0.90 GST: RazorpayX's `fees` includes its `tax`.
const FEE = { fees: 590, tax: 90 };

const processed = (id: string, fee: Partial<typeof FEE> = FEE) =>
  handleRazorpayPayoutWebhook("payout.processed", {
    id,
    status: "processed",
    utr: `utr_${randomUUID()}`,
    fee: fee.fees ? { feePaise: fee.fees, taxPaise: fee.tax ?? 0 } : null,
  });

/** The journal under `key` as account → signed paise (debit positive), or null when none is booked. */
async function journal(key: string) {
  const txn = await prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey: key },
    select: {
      kind: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  if (!txn) return null;
  return {
    kind: txn.kind,
    lines: Object.fromEntries(
      txn.entries.map((e) => [
        e.account.kind,
        (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise),
      ]),
    ),
  };
}

it("a ₹4,000 payout processed with a ₹5.90 fee books ₹5 of fee, ₹0.90 of input credit and ₹5.90 out of cash, once across a redelivery", async () => {
  const { providerPayoutId } = await sentPayout(
    400_000,
    razorpayX.createPayout,
  );

  await processed(providerPayoutId);
  await processed(providerPayoutId);

  expect(await journal(payoutFeeKey(providerPayoutId))).toEqual({
    kind: "GATEWAY_FEE",
    lines: { GATEWAY_FEE: 500, GST_INPUT_CREDIT: 90, CASH: -590 },
  });
  expect(
    await prisma.ledgerTransaction.count({
      where: {
        idempotencyKey: { startsWith: "payoutfee" },
        description: { contains: providerPayoutId },
      },
    }),
  ).toBe(1);
});

it("a reversal credits the fee back: the mirror is booked once and the fee nets to nothing", async () => {
  const { providerPayoutId } = await sentPayout(
    400_000,
    razorpayX.createPayout,
  );
  await processed(providerPayoutId);

  for (let i = 0; i < 2; i++) {
    await handleRazorpayPayoutWebhook("payout.reversed", {
      id: providerPayoutId,
      status: "reversed",
      failure_reason: "beneficiary bank returned the transfer",
      fee: { feePaise: FEE.fees, taxPaise: FEE.tax },
    });
  }

  expect(await journal(payoutFeeReversalKey(providerPayoutId))).toEqual({
    kind: "GATEWAY_FEE",
    lines: { GATEWAY_FEE: -500, GST_INPUT_CREDIT: -90, CASH: 590 },
  });
});

it("a status read that finds the payout processed books the fee the webhook never delivered, and a later webhook adds nothing", async () => {
  const { payout, providerPayoutId } = await sentPayout(
    400_000,
    razorpayX.createPayout,
  );

  await recordStatusRead(
    { rail: "expert", id: payout.id },
    {
      kind: "status",
      status: "processed",
      gatewayPayoutId: providerPayoutId,
      fee: { feePaise: FEE.fees, taxPaise: FEE.tax },
    },
    (err) => {
      throw err;
    },
  );
  await processed(providerPayoutId, { fees: 600, tax: 100 });

  expect((await journal(payoutFeeKey(providerPayoutId)))?.lines).toEqual({
    GATEWAY_FEE: 500,
    GST_INPUT_CREDIT: 90,
    CASH: -590,
  });
});

it("books nothing for a processed payout with no fee, for a payout still processing, or for a RazorpayX id that is not ours", async () => {
  const { providerPayoutId } = await sentPayout(
    400_000,
    razorpayX.createPayout,
  );
  await handleRazorpayPayoutWebhook("payout.updated", {
    id: providerPayoutId,
    status: "processing",
    fee: { feePaise: FEE.fees, taxPaise: FEE.tax },
  });
  await processed(providerPayoutId, {});
  expect(await journal(payoutFeeKey(providerPayoutId))).toBeNull();

  const stranger = `pout_${randomUUID()}`;
  await processed(stranger);
  expect(await journal(payoutFeeKey(stranger))).toBeNull();
});
