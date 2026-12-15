/**
 * Consultant Payout Accounts API
 * Manages bank accounts and UPI IDs for receiving payouts
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { PaymentGateway, PayoutAccountType } from "@prisma/client";
import { z } from "zod";
import { getSession } from "@/lib/auth-server";
import {
  getRazorpayPayoutsService,
  isRazorpayPayoutsConfigured,
} from "@/lib/payments/payouts";
import { requireFreshSession } from "@/lib/auth/step-up";
import {
  applyAwaitedAnswerIfReady,
  EXPERT_ERASED,
  expertErasedRefusal,
  saveExpertPayoutAccount,
} from "@/lib/payments/payouts/payout-account-change";
import { retireVendorObjects } from "@/lib/payments/payouts/reverse-penny-drop";
import { isRefusal } from "@/lib/errors/refusal";
import { refusalJson } from "@/lib/errors/refusal-json";
import type { ValidationAnswer } from "@/lib/payments/payouts/payout-account-name-check";
import {
  expertAccountView,
  PAYOUT_ACCOUNT_READ,
} from "@/lib/data/consultant-payout-setup";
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
      select: {
        payoutAccounts: {
          select: PAYOUT_ACCOUNT_READ,
          orderBy: { createdAt: "desc" },
        },
      },
      relationLoadStrategy: "join",
    });

    if (!expertProfile) {
      return NextResponse.json(
        { error: "Consultant profile not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({
      accounts: expertProfile.payoutAccounts.map(expertAccountView),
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
        user: { select: { name: true, email: true, erasedAt: true } },
        payoutAccounts: true,
      },
    });

    if (!expertProfile) {
      return NextResponse.json(
        { error: "Consultant profile not found" },
        { status: 404 },
      );
    }
    // No vendor object is made for an erased expert.
    if (expertProfile.user.erasedAt) throw expertErasedRefusal();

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
    let razorpayFundAccId: string;
    // Null until RazorpayX answers; the webhook or the PATCH reverify action records the answer then.
    let pennyDrop: ValidationAnswer | null = null;
    // Without a definite answer, the validation whose webhook answer the account waits for.
    let pendingValidationId: string | null = null;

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

    // Penny-drop the fresh fund account; a definite answer is scored against the PAN name now.
    try {
      const validation = await razorpayPayouts.validateBankAccount(
        razorpayFundAccId,
        { accountType: data.accountType === "UPI" ? "vpa" : "bank_account" },
      );
      if (validation.accountStatus === "unknown") {
        pendingValidationId = validation.id;
      } else {
        pennyDrop = {
          valid: validation.accountStatus === "valid",
          registeredName: validation.registeredName,
        };
      }
    } catch (err) {
      // Non-fatal: creation must not fail because the validator did.
      console.error("[payout-account] penny-drop error:", err);
    }

    const accountId = await saveExpertPayoutAccount({
      expertProfileId: expertProfile.id,
      payeeUserId: session.user.id,
      details: {
        provider: PaymentGateway.RAZORPAY,
        accountType: data.accountType,
        accountHolderName: data.accountHolderName,
        bankName: data.bankName,
        accountNumberLast4: data.accountNumber?.slice(-4),
        ifscCode: data.ifscCode,
        upiId: data.upiId,
        razorpayContactId,
        razorpayFundAccId,
      },
      validation: pennyDrop,
      pendingValidationId,
      replacesUnverifiedDefault: false,
    }).catch(async (error: unknown) => {
      // An erasure that won while the objects were made leaves them with no row to find, so they go now.
      if (isRefusal(error) && error.code === EXPERT_ERASED) {
        await retireVendorObjects(razorpayPayouts, session.user.id, {
          razorpayContactId: existingAccount?.razorpayContactId
            ? null
            : (razorpayContactId ?? null),
          razorpayFundAccId,
        });
      }
      throw error;
    });
    if (pendingValidationId) {
      await applyAwaitedAnswerIfReady(
        (id) => razorpayPayouts.fetchFundAccountValidation(id),
        expertProfile.id,
        accountId,
        pendingValidationId,
      );
    }
    const payoutAccount = await prisma.payoutAccount.findUniqueOrThrow({
      where: { id: accountId },
      select: PAYOUT_ACCOUNT_READ,
    });

    return NextResponse.json({
      success: true,
      account: expertAccountView(payoutAccount),
    });
  } catch (error) {
    const refused = refusalJson(error);
    if (refused) return refused;
    console.error("Error creating payout account:", error);
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Invalid data", details: error.issues },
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
