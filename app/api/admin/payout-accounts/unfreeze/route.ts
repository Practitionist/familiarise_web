/**
 * GET lists the payees whose payouts are frozen, with a payout the bank sent
 * back when there is one. POST lifts a payee's freeze: placed from the
 * bank-change email, or when the bank returned a paid payout. ADMIN; the POST
 * needs a fresh sign-in, a reason and writes an ops log row.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { reportSentryError } from "@/lib/observability/report";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const FROZEN = { payoutsFrozenAt: { not: null } } as const;
/** More frozen payees than this is a list for its own screen. */
const FROZEN_SHOWN = 200;
/** A returned payout freezes its account in the same commit, so a freeze that far from it had another cause. */
const SAME_COMMIT_MS = 60_000;

export async function GET() {
  const auth = await requireBackofficeSurface("payouts.manage");
  if (auth.error) return auth.error;
  try {
    const accounts = await prisma.payoutAccount.findMany({
      relationLoadStrategy: "join",
      where: FROZEN,
      // A freeze covers every account an expert has; the page names the expert once.
      distinct: ["expertProfileId"],
      orderBy: [{ expertProfileId: "asc" }, { isDefault: "desc" }],
      take: FROZEN_SHOWN,
      select: {
        expertProfileId: true,
        bankName: true,
        accountNumberLast4: true,
        payoutsFrozenAt: true,
        expertProfile: {
          select: { userId: true, user: { select: { name: true } } },
        },
      },
    });
    const returned = await prisma.expertPayout.findMany({
      where: {
        expertProfileId: { in: accounts.map((a) => a.expertProfileId) },
        status: "REVERSED",
        processedAt: { not: null },
      },
      distinct: ["expertProfileId"],
      orderBy: [{ expertProfileId: "asc" }, { failedAt: "desc" }],
      select: { expertProfileId: true, amountPaise: true, failedAt: true },
    });
    const organizations = await prisma.organizationPayoutAccount.findMany({
      where: FROZEN,
      orderBy: { payoutsFrozenAt: "asc" },
      take: FROZEN_SHOWN,
      select: {
        organizationId: true,
        bankName: true,
        accountNumberLast4: true,
        payoutsFrozenAt: true,
        organization: { select: { name: true } },
      },
    });
    const newestReturn = new Map(returned.map((r) => [r.expertProfileId, r]));
    const returnBehind = (a: (typeof accounts)[number]) => {
      const back = newestReturn.get(a.expertProfileId);
      if (!back?.failedAt || !a.payoutsFrozenAt) return null;
      const apart = Math.abs(
        back.failedAt.getTime() - a.payoutsFrozenAt.getTime(),
      );
      return apart <= SAME_COMMIT_MS ? back : null;
    };
    const payees = [
      ...accounts.map((a) => ({
        payee: "EXPERT" as const,
        payeeId: a.expertProfileId,
        userId: a.expertProfile.userId,
        name: a.expertProfile.user.name,
        bankName: a.bankName,
        last4: a.accountNumberLast4,
        frozenAt: a.payoutsFrozenAt,
        returnedPaise: returnBehind(a)?.amountPaise ?? null,
        returnedAt: returnBehind(a)?.failedAt ?? null,
      })),
      ...organizations.map((o) => ({
        payee: "ORG" as const,
        payeeId: o.organizationId,
        userId: null,
        name: o.organization.name,
        bankName: o.bankName,
        last4: o.accountNumberLast4,
        frozenAt: o.payoutsFrozenAt,
        returnedPaise: null,
        returnedAt: null,
      })),
    ];
    return NextResponse.json(withAmountCurrency({ payees }), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "admin",
      op: "GET /api/admin/payout-accounts/unfreeze",
    });
    return NextResponse.json(
      { error: "Could not load the payees whose payouts are frozen." },
      { status: 500 },
    );
  }
}

export const POST = withOpsAction(
  "payouts.manage",
  "payoutAccount.unfreeze",
  {
    payee: z.enum(["EXPERT", "ORG"]),
    payeeId: z.string().min(1),
  },
  {
    mode: "tx",
    run: async (tx, { body }) => {
      const lifted =
        body.payee === "EXPERT"
          ? await tx.payoutAccount.updateMany({
              where: {
                expertProfileId: body.payeeId,
                payoutsFrozenAt: { not: null },
              },
              data: { payoutsFrozenAt: null },
            })
          : await tx.organizationPayoutAccount.updateMany({
              where: {
                organizationId: body.payeeId,
                payoutsFrozenAt: { not: null },
              },
              data: { payoutsFrozenAt: null },
            });
      if (lifted.count === 0) {
        throw new OpsRefusal(
          "NOT_FROZEN",
          "Payouts are not frozen for this payee.",
          409,
        );
      }
      const kind = body.payee === "EXPERT" ? "ExpertProfile" : "Organization";
      return {
        target: { kind, id: body.payeeId },
        before: { frozen: true },
        after: { frozen: false, accounts: lifted.count },
        response: { unfrozen: lifted.count },
      };
    },
  },
  { stepUp: true },
);
