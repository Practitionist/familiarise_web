/**
 * What the real erasure leaves on an expert's payout accounts, on Postgres: an administrator's
 * free-text reason reads "Erased" while the decision stays, and a fund-account validation that
 * completes afterwards (RazorpayX's late `fund_account.validation.completed`) writes nothing back.
 */
import "../fixtures/erasure-vendors-succeed";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import { handleFundAccountValidationWebhook } from "../../lib/payments/payouts/reverse-penny-drop";
import { seedHost } from "./booking/harness";
import { seedUser } from "./seed";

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

it("an administrator's reason on an erased expert's account reads Erased, and the decision stays", async () => {
  const host = await seedHost();
  const { userId: adminId } = await seedUser("ADMIN");
  const decidedAt = new Date("2026-12-01T10:00:00Z");
  const approved = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_${randomUUID()}`,
      bankRegisteredName: "R KUMAR",
      nameMatchScore: 75,
      nameCheck: "APPROVED",
      isVerified: true,
      nameDecidedById: adminId,
      nameDecidedAt: decidedAt,
      nameDecisionReason: "R KUMAR is Rajesh Kumar, checked by phone",
    },
  });
  const unchecked = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_${randomUUID()}`,
    },
  });

  await scrubUser(prisma, host.userId, { selfService: true });

  const decision = {
    nameCheck: true,
    isVerified: true,
    nameMatchScore: true,
    nameDecidedById: true,
    nameDecidedAt: true,
    nameDecisionReason: true,
  } as const;
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: approved.id },
      select: decision,
    }),
  ).toEqual({
    nameCheck: "APPROVED",
    isVerified: true,
    nameMatchScore: 75,
    nameDecidedById: adminId,
    nameDecidedAt: decidedAt,
    nameDecisionReason: "Erased",
  });
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: unchecked.id },
      select: { nameDecisionReason: true },
    }),
  ).toEqual({ nameDecisionReason: null });
});
