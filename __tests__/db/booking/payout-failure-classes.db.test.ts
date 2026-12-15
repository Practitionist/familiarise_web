/**
 * What a failed payout does by the class of RazorpayX's reason, on real Postgres through the real
 * webhook handler: a bad account is made unverified and paid once to the account verified next; a
 * replayed failure changes nothing; a return after completion unverifies on a bad-account code and
 * freezes otherwise; an unknown code, a rejection and a refused send are OTHER and never retried.
 */
import prisma from "../../../lib/prisma";
import { openPayoutControlsForSuite } from "./harness-payout-controls";

jest.mock("../../../lib/redis", () =>
  jest.requireActual("./harness-payout-mocks").redisOpenMock(),
);
jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-payout-mocks").cronLeaseMock(),
);
jest.mock("../../../lib/feature-flags", () =>
  jest.requireActual("./harness-payout-mocks").livePayoutsMock(),
);
jest.mock("../../../lib/payments/payouts/balance-preflight", () =>
  jest.requireActual("./harness-payout-mocks").balanceCoversMock(),
);
jest.mock("../../../lib/payments/payouts/razorpay-payouts", () =>
  jest.requireActual("./harness-payout-mocks").razorpayXMock(),
);

import { RazorpayXHttpError } from "../../../lib/payments/payouts/razorpay-payouts";
import { processPayoutById } from "../../../lib/payments/payouts/payout-service";
import { buildConsultantEarningsPayload } from "../../../lib/data/consultant-earnings-analytics";
import {
  bellMessageFor,
  deliverFailure,
  mintApproved,
  payoutOf,
  seedPayee,
  seedReadyEarning,
  seedVerifiedAccount,
  send,
  sentPayout,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";

const { createPayout } = razorpayX;

const SHARE = 400_000;

payoutDoublesForSuite();
openPayoutControlsForSuite();

const accountOf = (id: string) =>
  prisma.payoutAccount.findUniqueOrThrow({ where: { id } });

const sendOne = () => sentPayout(SHARE, createPayout);

it("a ₹4,000 payout failed with bank_account_closed unverifies the account and pays the ₹4,000 once to the expert's new verified account", async () => {
  const { host, account, earning, payout, providerPayoutId } = await sendOne();

  await deliverFailure(providerPayoutId, {
    code: "bank_account_closed",
    source: "beneficiary_bank",
  });

  expect(await payoutOf(payout.id)).toMatchObject({
    status: "FAILED",
    failureClass: "BAD_ACCOUNT",
    failureCode: "bank_account_closed",
    failureSource: "beneficiary_bank",
    failedAt: expect.any(Date),
  });
  expect(await accountOf(account.id)).toMatchObject({
    isVerified: false,
    nameCheck: null,
    bankRegisteredName: null,
    nameMatchScore: null,
    nameDecidedById: null,
    payoutsFrozenAt: null,
  });
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earning.id },
    }),
  ).toMatchObject({
    status: "READY",
    payoutId: null,
    releasedFromPayoutId: payout.id,
  });
  expect(await bellMessageFor(payout.id)).toEqual([
    "Your bank couldn't accept your payout of ₹4,000 because the account details aren't valid (the bank said: account closed). The money is safe in your balance. Please check your bank account on the Get paid page and verify it again. We'll pay you in the next payout after that.",
  ]);

  // Nothing is minted to the unverified account.
  const { createPayoutBatch } =
    await import("../../../lib/payments/payouts/payout-service");
  expect(await createPayoutBatch([host.expertProfileId])).toMatchObject({
    minted: 0,
  });

  // The expert verifies a new account; the next batch pays the ₹4,000 to it, once.
  const fresh = await seedVerifiedAccount(host.expertProfileId);
  const next = await mintApproved(host.expertProfileId);
  expect(next).toMatchObject({
    payoutAccountId: fresh.id,
    amountPaise: SHARE,
  });
  await send(next.id, createPayout);
  const fundAccounts = createPayout.mock.calls.map(
    ([req]: [{ fundAccountId: string }]) => req.fundAccountId,
  );
  expect(fundAccounts).toEqual([
    account.razorpayFundAccId,
    fresh.razorpayFundAccId,
  ]);
});

it("a replayed payout.failed webhook changes nothing the second time", async () => {
  const { account, payout, providerPayoutId } = await sendOne();
  await deliverFailure(providerPayoutId, { code: "bank_account_closed" });
  const first = await payoutOf(payout.id);
  // The expert verifies the same account again before the replay arrives.
  await prisma.payoutAccount.update({
    where: { id: account.id },
    data: { isVerified: true, nameCheck: "MATCHED" },
  });

  await deliverFailure(providerPayoutId, { code: "bank_account_closed" });

  expect(await payoutOf(payout.id)).toMatchObject({
    failedAt: first.failedAt,
    status: "FAILED",
  });
  expect(await accountOf(account.id)).toMatchObject({ isVerified: true });
  expect(await bellMessageFor(payout.id)).toHaveLength(1);
});

async function completed() {
  const done = await sendOne();
  await prisma.expertPayout.update({
    where: { id: done.payout.id },
    data: { status: "COMPLETED", processedAt: new Date() },
  });
  await prisma.expertEarnings.updateMany({
    where: { payoutId: done.payout.id },
    data: { status: "PAID", paidAt: new Date() },
  });
  return done;
}

it("a ₹4,000 payout returned after completion with bank_account_invalid unverifies, does not freeze, and reopens the ₹4,000", async () => {
  const { account, earning, payout, providerPayoutId } = await completed();

  await deliverFailure(
    providerPayoutId,
    { code: "bank_account_invalid", source: "beneficiary_bank" },
    "reversed",
  );

  expect(await payoutOf(payout.id)).toMatchObject({
    status: "REVERSED",
    failureClass: "BAD_ACCOUNT",
  });
  expect(await accountOf(account.id)).toMatchObject({
    isVerified: false,
    nameCheck: null,
    payoutsFrozenAt: null,
  });
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earning.id },
    }),
  ).toMatchObject({ status: "READY", payoutId: null });
  expect(await bellMessageFor(payout.id)).toEqual([
    expect.stringContaining("(the bank said: account details invalid)"),
  ]);
  // The page tells the expert to verify again while the reopened ₹4,000 waits.
  const { payouts } = await buildConsultantEarningsPayload(
    payout.expertProfileId,
  );
  expect(payouts.find((p) => p.id === payout.id)?.failureLine).toMatch(
    /Please check your bank account on the Get paid page and verify it again\./,
  );
});

it("a ₹4,000 payout returned after completion with no code keeps today's freeze", async () => {
  const { account, payout, providerPayoutId } = await completed();

  await deliverFailure(providerPayoutId, { code: null }, "reversed");

  expect(await payoutOf(payout.id)).toMatchObject({
    status: "REVERSED",
    failureClass: "OTHER",
  });
  expect(await accountOf(account.id)).toMatchObject({
    isVerified: true,
    payoutsFrozenAt: expect.any(Date),
  });
});

it("an unknown reason code is OTHER: account untouched, no retry, one PAYOUT_FAILURE_CODE_UNKNOWN event", async () => {
  const { account, payout, providerPayoutId } = await sendOne();

  await deliverFailure(providerPayoutId, {
    code: "some_new_reason",
    source: "gateway",
  });

  expect(await payoutOf(payout.id)).toMatchObject({
    status: "FAILED",
    failureClass: "OTHER",
    failureCode: "some_new_reason",
  });
  expect(await accountOf(account.id)).toMatchObject({ isVerified: true });
  const events = await prisma.systemEvent.findMany({
    where: {
      message: { contains: `payout ${payout.id} failed with RazorpayX reason` },
    },
  });
  expect(events).toHaveLength(1);
  expect(events[0].message).toMatch(/^PAYOUT_FAILURE_CODE_UNKNOWN/);
  expect(await bellMessageFor(payout.id)).toEqual([
    "Your payout of ₹4,000 didn't go through. The money is back in your balance and will go out with the next weekly payout. If this happens again, please contact support.",
  ]);
});

it("payout.rejected is OTHER even with a transient code", async () => {
  const { payout, providerPayoutId } = await sendOne();

  await deliverFailure(
    providerPayoutId,
    { code: "gateway_timeout", source: "gateway" },
    "rejected",
  );

  expect(await payoutOf(payout.id)).toMatchObject({
    status: "FAILED",
    failureClass: "OTHER",
  });
});

it("a send-time 4xx is OTHER, stores no RazorpayX code, and tells the expert the weekly payout takes it", async () => {
  const { host, buyer } = await seedPayee();
  await seedReadyEarning(host.expertProfileId, buyer.userId, SHARE);
  const payout = await mintApproved(host.expertProfileId);
  createPayout.mockRejectedValueOnce(
    new RazorpayXHttpError(
      "The fund account is not active",
      "BAD_REQUEST_ERROR",
      400,
    ),
  );

  await processPayoutById(payout.id);

  expect(await payoutOf(payout.id)).toMatchObject({
    status: "FAILED",
    failureClass: "OTHER",
    failureCode: null,
  });
  expect(await bellMessageFor(payout.id)).toEqual([
    expect.stringMatching(/^Your payout of ₹4,000 didn't go through\./),
  ]);
});
