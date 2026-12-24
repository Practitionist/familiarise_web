import { faker } from "@faker-js/faker";
import { PaymentGateway, PayoutAccountType } from "@prisma/client";
import prisma from "../../lib/prisma";
import {
  INDIAN_BANKS,
  generateIfscCode,
  generateUpiId,
  generateRazorpayContactId,
  generateRazorpayFundAccountId,
  generateAccountNumberLast4,
  weightedRandom,
  PAYOUT_ACCOUNT_TYPE_WEIGHTS,
} from "./utils";

// Configuration
const MIN_ACCOUNTS_PER_EXPERT = 1;
const MAX_ACCOUNTS_PER_EXPERT = 2;
// 80% validated by the bank; none verified, since the seed confirms no PAN to check the name against.
const VALIDATION_RATE = 0.8;

interface PayoutAccountData {
  expertProfileId: string;
  provider: PaymentGateway;
  accountType: PayoutAccountType;
  accountHolderName?: string;
  bankName?: string;
  accountNumberLast4?: string;
  ifscCode?: string;
  upiId?: string;
  razorpayContactId?: string;
  razorpayFundAccId?: string;
  validated: boolean;
  isDefault: boolean;
}

type PayoutAccountDetails = Pick<
  PayoutAccountData,
  "provider" | "accountType"
> &
  Partial<PayoutAccountData>;

/**
 * Generate bank account details
 */
function generateBankAccountDetails(expertName: string): PayoutAccountDetails {
  const bank = faker.helpers.arrayElement(INDIAN_BANKS);
  return {
    provider: PaymentGateway.RAZORPAY,
    accountType: PayoutAccountType.BANK_ACCOUNT,
    accountHolderName: expertName,
    bankName: bank.name,
    accountNumberLast4: generateAccountNumberLast4(),
    ifscCode: generateIfscCode(bank),
    razorpayContactId: generateRazorpayContactId(),
    razorpayFundAccId: generateRazorpayFundAccountId(),
  };
}

/**
 * Generate UPI account details
 */
function generateUpiAccountDetails(expertName: string): PayoutAccountDetails {
  return {
    provider: PaymentGateway.RAZORPAY,
    accountType: PayoutAccountType.UPI,
    accountHolderName: expertName,
    upiId: generateUpiId(expertName),
    razorpayContactId: generateRazorpayContactId(),
    razorpayFundAccId: generateRazorpayFundAccountId(),
  };
}

/**
 * Generate payout account data based on account type
 */
function generatePayoutAccountData(
  expertProfileId: string,
  expertName: string,
  accountType: PayoutAccountType,
  isDefault: boolean,
): PayoutAccountData {
  let accountDetails: PayoutAccountDetails;

  switch (accountType) {
    case PayoutAccountType.BANK_ACCOUNT:
      accountDetails = generateBankAccountDetails(expertName);
      break;
    case PayoutAccountType.UPI:
      accountDetails = generateUpiAccountDetails(expertName);
      break;
    default:
      accountDetails = generateBankAccountDetails(expertName);
  }

  return {
    expertProfileId,
    validated: faker.datatype.boolean({ probability: VALIDATION_RATE }),
    isDefault,
    ...accountDetails,
  };
}

export async function createPayoutAccounts(): Promise<void> {
  console.log("Creating payout accounts...");

  // Get all experts with their profiles
  const experts = await prisma.user.findMany({
    where: {
      expertProfile: {
        isNot: null,
      },
    },
    select: {
      id: true,
      name: true,
      expertProfile: {
        select: {
          id: true,
        },
      },
    },
  });

  if (experts.length === 0) {
    console.warn("No experts found for payout account creation");
    return;
  }

  console.log(`Found ${experts.length} experts`);

  let totalCreated = 0;
  const payoutAccountsToCreate: PayoutAccountData[] = [];

  for (const expert of experts) {
    if (!expert.expertProfile) continue;

    const expertProfileId = expert.expertProfile.id;
    const expertName = expert.name || "Account Holder";

    // Determine number of accounts for this expert (1-3)
    const numAccounts = faker.number.int({
      min: MIN_ACCOUNTS_PER_EXPERT,
      max: MAX_ACCOUNTS_PER_EXPERT,
    });

    // Track used account types to avoid duplicates
    const usedTypes = new Set<PayoutAccountType>();

    for (let i = 0; i < numAccounts; i++) {
      const isDefault = i === 0; // First account is default

      // Get account type, ensuring no duplicates
      let accountType: PayoutAccountType;
      do {
        accountType = weightedRandom(PAYOUT_ACCOUNT_TYPE_WEIGHTS);
      } while (
        usedTypes.has(accountType) &&
        usedTypes.size < PAYOUT_ACCOUNT_TYPE_WEIGHTS.length
      );

      usedTypes.add(accountType);

      const accountData = generatePayoutAccountData(
        expertProfileId,
        expertName,
        accountType,
        isDefault,
      );

      payoutAccountsToCreate.push(accountData);
    }
  }

  // Create accounts in batches for better performance
  const BATCH_SIZE = 50;
  for (let i = 0; i < payoutAccountsToCreate.length; i += BATCH_SIZE) {
    const batch = payoutAccountsToCreate.slice(i, i + BATCH_SIZE);

    try {
      await prisma.payoutAccount.createMany({
        data: batch.map((account) => ({
          expertProfileId: account.expertProfileId,
          provider: account.provider,
          accountType: account.accountType,
          accountHolderName: account.accountHolderName,
          bankName: account.bankName,
          accountNumberLast4: account.accountNumberLast4,
          ifscCode: account.ifscCode,
          upiId: account.upiId,
          razorpayContactId: account.razorpayContactId,
          razorpayFundAccId: account.razorpayFundAccId,
          ...(account.validated && {
            nameCheck: "AWAITING_PAN_NAME" as const,
            bankRegisteredName: account.accountHolderName,
          }),
          isDefault: account.isDefault,
        })),
        skipDuplicates: true,
      });

      totalCreated += batch.length;
      console.log(
        `Created ${totalCreated}/${payoutAccountsToCreate.length} payout accounts...`,
      );
    } catch (error) {
      console.error(`Failed to create batch starting at ${i}:`, error);
      // Continue with next batch
    }
  }

  // Log summary
  const summary = await prisma.payoutAccount.groupBy({
    by: ["accountType"],
    _count: true,
  });

  console.log("\nPayout Accounts Summary:");
  console.log(`Total created: ${totalCreated}`);
  for (const item of summary) {
    console.log(`  ${item.accountType}: ${item._count}`);
  }

  const defaultAccounts = await prisma.payoutAccount.count({
    where: { isDefault: true },
  });
  const validatedAccounts = await prisma.payoutAccount.count({
    where: { nameCheck: { not: null } },
  });

  console.log(`  Default accounts: ${defaultAccounts}`);
  console.log(`  Validated accounts awaiting a PAN: ${validatedAccounts}`);
}
