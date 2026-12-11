/**
 * Consultant Payout Accounts API
 * Manages bank accounts and UPI IDs for receiving payouts
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { PaymentGateway, PayoutAccountType } from "@prisma/client";
import { z } from "zod";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { getSession } from "@/lib/auth-server";
import {
  getRazorpayPayoutsService,
  isRazorpayPayoutsConfigured,
} from "@/lib/payments/payouts";
import { requireFreshSession } from "@/lib/auth/step-up";
import {
  consultantDefaultSwitchStamp,
  consultantPayoutFreezeUrl,
  emailPayoutAccountChanged,
} from "@/lib/payments/payouts/payout-account-change";
import { readJsonBody } from "@/lib/api/parse";

// Validation schemas
const createBankAccountSchema = z.object({
  accountType: z.enum([PayoutAccountType.BANK_ACCOUNT, PayoutAccountType.UPI]),
  accountHolderName: z.string().min(2),
  bankName: z.string().optional(),
  accountNumber: z.string().optional(),
  ifscCode: z.string().length(11).optional(),
  upiId: z.string().optional(),
});

/**
 * GET /api/consultant/payout-accounts
 * List consultant's payout accounts
 */
export async function GET() {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Get consultant profile
    const expertProfile = await prisma.expertProfile.findUnique({
      where: { userId: session.user.id },
      include: {
        payoutAccounts: {
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!expertProfile) {
      return NextResponse.json(
        { error: "Consultant profile not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({
      accounts: expertProfile.payoutAccounts,
    });
  } catch (error) {
    console.error("Error fetching payout accounts:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "consultant" } },
    );
    return NextResponse.json(
      { error: "Failed to fetch payout accounts" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/consultant/payout-accounts
 * Add a new payout account
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const stale = requireFreshSession(session);
    if (stale) return stale;

    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;
    const data = createBankAccountSchema.parse(body);

    // Get consultant profile with user info
    const expertProfile = await prisma.expertProfile.findUnique({
      where: { userId: session.user.id },
      include: {
        user: { select: { name: true, email: true } },
        payoutAccounts: true,
      },
    });

    if (!expertProfile) {
      return NextResponse.json(
        { error: "Consultant profile not found" },
        { status: 404 },
      );
    }

    // Validate based on account type
    if (data.accountType === PayoutAccountType.BANK_ACCOUNT) {
      if (!data.accountNumber || !data.ifscCode) {
        return NextResponse.json(
          {
            error:
              "Account number and IFSC code are required for bank accounts",
          },
          { status: 400 },
        );
      }
    } else if (!data.upiId) {
      return NextResponse.json(
        { error: "UPI ID is required for UPI accounts" },
        { status: 400 },
      );
    }

    // Without RazorpayX the row would have no fund account and could never verify.
    if (!isRazorpayPayoutsConfigured()) {
      return NextResponse.json(
        {
          error:
            "RazorpayX payouts are not configured on the platform yet; bank details were not saved.",
          code: "RAZORPAYX_UNCONFIGURED",
        },
        { status: 503 },
      );
    }

    let razorpayContactId: string | undefined;
    let razorpayFundAccId: string | undefined;
    // Payout selection requires isVerified; a synchronous "valid" penny-drop verifies at creation.
    let pennyDropVerified = false;

    const razorpayPayouts = getRazorpayPayoutsService();

    // Check if contact already exists
    const existingAccount = expertProfile.payoutAccounts.find(
      (acc) => acc.razorpayContactId,
    );

    if (existingAccount?.razorpayContactId) {
      razorpayContactId = existingAccount.razorpayContactId;
    } else {
      // Create new contact
      const contact = await razorpayPayouts.createContact({
        name: data.accountHolderName || expertProfile.user.name || "Unknown",
        email: expertProfile.user.email || "",
        type: "vendor",
        referenceId: expertProfile.id,
      });
      razorpayContactId = contact.id;
    }

    // Create fund account
    if (data.accountType === PayoutAccountType.BANK_ACCOUNT) {
      const fundAccount = await razorpayPayouts.createFundAccount({
        contactId: razorpayContactId,
        accountType: "bank_account",
        bankAccount: {
          name: data.accountHolderName,
          ifsc: data.ifscCode!,
          accountNumber: data.accountNumber!,
        },
      });
      razorpayFundAccId = fundAccount.id;
    } else {
      const fundAccount = await razorpayPayouts.createFundAccount({
        contactId: razorpayContactId,
        accountType: "vpa",
        vpa: {
          address: data.upiId!,
        },
      });
      razorpayFundAccId = fundAccount.id;
    }

    // Penny-drop the fresh fund account. A "created" (async) or failed
    // validation leaves isVerified:false — the PATCH reverify action
    // retries it; a synchronous "valid" verifies on the spot.
    if (razorpayFundAccId) {
      try {
        const validation = await razorpayPayouts.validateBankAccount(
          razorpayFundAccId,
          { accountType: data.accountType === "UPI" ? "vpa" : "bank_account" },
        );
        pennyDropVerified = validation.accountStatus === "valid";
      } catch (err) {
        // Non-fatal: creation must not fail because the validator did.
        console.error("[payout-account] penny-drop error:", err);
      }
    }

    // Set as default if first account
    const isFirst = expertProfile.payoutAccounts.length === 0;
    let stamp = isFirst
      ? await consultantDefaultSwitchStamp(prisma, expertProfile.id, null)
      : {};

    // Create payout account record
    const accountData = {
      expertProfileId: expertProfile.id,
      provider: PaymentGateway.RAZORPAY,
      accountType: data.accountType,
      accountHolderName: data.accountHolderName,
      bankName: data.bankName,
      accountNumberLast4: data.accountNumber?.slice(-4),
      ifscCode: data.ifscCode,
      upiId: data.upiId,
      razorpayContactId,
      razorpayFundAccId,
      // False until a penny-drop returns "valid"; the PATCH reverify action retries.
      isVerified: pennyDropVerified,
    };
    let payoutAccount;
    try {
      payoutAccount = await prisma.payoutAccount.create({
        data: { ...accountData, isDefault: isFirst, ...stamp },
      });
    } catch (error) {
      // A concurrent first add took the default slot (payout_account_one_default).
      if (!isFirst || !isUniqueViolation(error)) throw error;
      payoutAccount = await prisma.payoutAccount.create({
        data: { ...accountData, isDefault: false },
      });
      stamp = {};
    }
    if (stamp.payoutsAllowedFromAt) {
      await emailPayoutAccountChanged(
        [session.user.id],
        consultantPayoutFreezeUrl(),
      );
    }

    return NextResponse.json({
      success: true,
      account: payoutAccount,
    });
  } catch (error) {
    console.error("Error creating payout account:", error);
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Invalid data", details: error.errors },
        { status: 400 },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "consultant" } },
    );
    return NextResponse.json(
      { error: "Failed to create payout account" },
      { status: 500 },
    );
  }
}
