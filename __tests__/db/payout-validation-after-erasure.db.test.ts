/**
 * A fund-account validation that completes after its expert was erased writes nothing back:
 * the real erasure, then RazorpayX's late `fund_account.validation.completed`, on Postgres.
 */
import "../fixtures/erasure-vendors-succeed";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import { handleFundAccountValidationWebhook } from "../../lib/payments/payouts/reverse-penny-drop";
import { seedHost } from "./booking/harness";

it("a validation answered after the erasure leaves the erased account's bank fields empty", async () => {
  const host = await seedHost();
  await prisma.expertTaxInfo.create({
    data: {
      expertProfileId: host.expertProfileId,
      panLast4: "234F",
      panHolderName: "Asha Rao",
      isPanVerified: true,
    },
  });
  const fundAccountId = `fa_${randomUUID()}`;
  const account = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "UPI",
      upiId: "asha@upi",
      razorpayFundAccId: fundAccountId,
    },
  });

  await scrubUser(prisma, host.userId, { selfService: true });
  await handleFundAccountValidationWebhook(
    "fund_account.validation.completed",
    {
      id: `fav_${randomUUID()}`,
      status: "completed",
      reference_id: host.expertProfileId,
      fund_account: {
        id: fundAccountId,
        account_type: "vpa",
        vpa: { address: "asha@upi" },
      },
      validation_results: {
        account_status: "active",
        registered_name: "Asha Rao",
      },
    },
  );

  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: account.id },
      select: {
        upiId: true,
        bankRegisteredName: true,
        nameCheck: true,
        isVerified: true,
      },
    }),
  ).toEqual({
    upiId: null,
    bankRegisteredName: null,
    nameCheck: null,
    isVerified: false,
  });
});
