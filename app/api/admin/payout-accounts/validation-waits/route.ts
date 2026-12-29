/**
 * The payout accounts, of experts and organisations, that have waited on one bank validation for more
 * than a day. GET lists them, longest wait first; POST reads the validation of one again and writes its
 * answer as the webhook would have. ADMIN, step-up, a reason and an ops log row for every read.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { reportSentryError } from "@/lib/observability/report";
import {
  applyAwaitedAnswerIfReady,
  applyAwaitedOrgAnswerIfReady,
} from "@/lib/payments/payouts/payout-account-change";
import {
  getRazorpayPayoutsService,
  isRazorpayPayoutsConfigured,
} from "@/lib/payments/payouts/razorpay-payouts";
import {
  isLiveValidationReservation,
  isValidationReservation,
} from "@/lib/payments/payouts/validation-reservation";
import { idSchema } from "@/schemas/common/id";

/** A wait is listed once it is older than this; most banks answer within minutes. */
const LISTED_AFTER_MS = 24 * 60 * 60 * 1000;

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("payouts.manage");
  if (auth.error) return auth.error;
  try {
    const { limit, skip } = readPageParams(req.nextUrl.searchParams);
    const waiting = {
      pendingValidationId: { not: null },
      pendingValidationAt: { lt: new Date(Date.now() - LISTED_AFTER_MS) },
    };
    // Each rail's oldest up to the page's end, merged: the page is a slice of both in one order.
    const oldestFirst = {
      orderBy: [
        { pendingValidationAt: "asc" as const },
        { id: "asc" as const },
      ],
      take: skip + limit,
      relationLoadStrategy: "join" as const,
    };
    const orgWaiting = { ...waiting, status: "PENDING_VERIFICATION" as const };
    const experts = await prisma.payoutAccount.findMany({
      ...oldestFirst,
      where: waiting,
      select: {
        id: true,
        accountType: true,
        bankName: true,
        accountNumberLast4: true,
        pendingValidationAt: true,
        expertProfile: {
          select: { userId: true, user: { select: { name: true } } },
        },
      },
    });
    const organizations = await prisma.organizationPayoutAccount.findMany({
      ...oldestFirst,
      where: orgWaiting,
      select: {
        id: true,
        organizationId: true,
        bankName: true,
        accountNumberLast4: true,
        pendingValidationAt: true,
        organization: { select: { name: true } },
      },
    });
    const total =
      (await prisma.payoutAccount.count({ where: waiting })) +
      (await prisma.organizationPayoutAccount.count({ where: orgWaiting }));
    const waits = [
      ...experts.map((a) => ({
        payee: "EXPERT" as const,
        payoutAccountId: a.id,
        payeeId: a.expertProfile.userId,
        name: a.expertProfile.user.name,
        isUpi: a.accountType === "UPI",
        bankName: a.bankName,
        last4: a.accountNumberLast4,
        waitingSince: a.pendingValidationAt,
      })),
      ...organizations.map((a) => ({
        payee: "ORG" as const,
        payoutAccountId: a.id,
        payeeId: a.organizationId,
        name: a.organization.name,
        isUpi: false,
        bankName: a.bankName,
        last4: a.accountNumberLast4,
        waitingSince: a.pendingValidationAt,
      })),
    ]
      .sort(
        (a, b) =>
          Number(a.waitingSince) - Number(b.waitingSince) ||
          (a.payoutAccountId < b.payoutAccountId ? -1 : 1),
      )
      .slice(skip, skip + limit);
    return NextResponse.json(
      { total, waits },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "admin",
      op: "GET /api/admin/payout-accounts/validation-waits",
    });
    return NextResponse.json(
      { error: "Could not load the accounts waiting for the bank." },
      { status: 500 },
    );
  }
}

const notWaiting = () =>
  new OpsRefusal(
    "NOT_WAITING",
    "This account isn't waiting for the bank any more. Reload the list.",
  );

/** The wait to read: only a validation RazorpayX issued has an answer to read back. */
function readableValidation(pendingValidationId: string | null): string {
  if (!pendingValidationId) throw notWaiting();
  if (isLiveValidationReservation(pendingValidationId)) {
    throw new OpsRefusal(
      "CHECK_RUNNING",
      "The expert is checking this account right now. Try again in a few minutes.",
    );
  }
  if (isValidationReservation(pendingValidationId)) {
    throw new OpsRefusal(
      "CHECK_NEVER_SENT",
      "The last check never reached the bank, so there is no answer to read. Ask the expert to press Check again.",
    );
  }
  return pendingValidationId;
}

/** Reads the awaited validation of one account and writes what the bank said. */
async function readAwaitedValidation(
  payee: "EXPERT" | "ORG",
  payoutAccountId: string,
) {
  const readValidation = (id: string) =>
    getRazorpayPayoutsService().fetchFundAccountValidation(id);
  const where = { id: payoutAccountId };
  if (payee === "ORG") {
    const account = await prisma.organizationPayoutAccount.findUnique({
      where,
      select: { pendingValidationId: true },
    });
    return applyAwaitedOrgAnswerIfReady(
      readValidation,
      payoutAccountId,
      readableValidation(account?.pendingValidationId ?? null),
    );
  }
  const account = await prisma.payoutAccount.findUnique({
    where,
    select: { pendingValidationId: true, expertProfileId: true },
  });
  if (!account) throw notWaiting();
  return applyAwaitedAnswerIfReady(
    readValidation,
    account.expertProfileId,
    payoutAccountId,
    readableValidation(account.pendingValidationId),
  );
}

export const POST = withOpsAction(
  "payouts.manage",
  "payoutAccount.validation.read",
  {
    payee: z.enum(["EXPERT", "ORG"]),
    payoutAccountId: idSchema,
  },
  {
    mode: "gateway",
    target: ({ body }) => ({
      kind:
        body.payee === "EXPERT" ? "PayoutAccount" : "OrganizationPayoutAccount",
      id: body.payoutAccountId,
    }),
    run: async ({ body }) => {
      if (!isRazorpayPayoutsConfigured()) {
        throw new OpsRefusal(
          "RAZORPAYX_UNCONFIGURED",
          "RazorpayX isn't set up here, so there is nobody to ask.",
          503,
        );
      }
      const answer = await readAwaitedValidation(
        body.payee,
        body.payoutAccountId,
      );
      if (answer === "NOT_WAITING") throw notWaiting();
      if (answer === "UNREAD") {
        throw new OpsRefusal(
          "ANSWER_UNREAD",
          "We couldn't read the bank's answer, so nothing changed. Try again in a few minutes.",
          502,
        );
      }
      return {
        target: {
          kind:
            body.payee === "EXPERT"
              ? "PayoutAccount"
              : "OrganizationPayoutAccount",
          id: body.payoutAccountId,
        },
        after: { answer },
        response: { answer },
      };
    },
  },
  { stepUp: true },
);
