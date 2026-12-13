/**
 * What the real erasure leaves on an expert's payout accounts, on Postgres: an administrator's
 * free-text reason reads "Erased" while the decision stays, and a bank answer that arrives
 * afterwards (RazorpayX's late `fund_account.validation.completed`, or a reverify's synchronous
 * reply) writes nothing back, nor can new payout details be saved for the erased expert.
 */
import "../fixtures/erasure-vendors-succeed";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import { handleFundAccountValidationWebhook } from "../../lib/payments/payouts/reverse-penny-drop";
import {
  recordAccountValidation,
  saveExpertPayoutAccount,
} from "../../lib/payments/payouts/payout-account-change";

jest.mock("../../lib/email/senders/security", () => ({
  sendSecurityNoticeEmail: async () => undefined,
}));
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
  const validationId = `fav_${randomUUID().slice(0, 14)}`;
  const account = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "UPI",
      upiId: "asha@upi",
      razorpayFundAccId: fundAccountId,
      pendingValidationId: validationId,
    },
  });

  await scrubUser(prisma, host.userId, { selfService: true });
  await handleFundAccountValidationWebhook(
    "fund_account.validation.completed",
    {
      id: validationId,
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

it("a reverify's synchronous answer that lands after the erasure writes nothing back", async () => {
  const host = await seedHost();
  // The account as a reverify leaves it while the bank is asked: no answer yet.
  const account = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      accountHolderName: "Asha Rao",
      accountNumberLast4: "4321",
      razorpayFundAccId: `fa_${randomUUID()}`,
    },
  });

  await scrubUser(prisma, host.userId, { selfService: true });
  const written = await recordAccountValidation(
    host.expertProfileId,
    { id: account.id, nameCheck: null },
    { valid: true, registeredName: "ASHA RAO" },
  );

  expect(written).toBe(0);
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: account.id },
      select: { bankRegisteredName: true, nameCheck: true },
    }),
  ).toEqual({ bankRegisteredName: null, nameCheck: null });
});

it("no payout details are saved for an expert erased while they were on the way", async () => {
  const host = await seedHost();
  await scrubUser(prisma, host.userId, { selfService: true });

  await expect(
    saveExpertPayoutAccount({
      expertProfileId: host.expertProfileId,
      payeeUserId: host.userId,
      details: {
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
        accountHolderName: "Asha Rao",
        accountNumberLast4: "4321",
        ifscCode: "HDFC0000001",
        razorpayFundAccId: `fa_${randomUUID()}`,
      },
      validation: { valid: true, registeredName: "ASHA RAO" },
      replacesUnverifiedDefault: false,
    }),
  ).rejects.toMatchObject({ code: "EXPERT_ERASED" });
  expect(
    await prisma.payoutAccount.count({
      where: { expertProfileId: host.expertProfileId },
    }),
  ).toBe(0);
});
