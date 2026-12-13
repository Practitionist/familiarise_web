/**
 * POST /api/consultant/payout-accounts/[id]/evidence-case — opens, or returns, the support case
 * an expert sends a cancelled cheque or bank statement to for one of their payout accounts, and
 * links the account to it; an administrator's approval accepts only a file from that case.
 */

import { NextRequest, NextResponse } from "next/server";

import { getSession } from "@/lib/auth-server";
import { malformedIdResponse } from "@/lib/api/parse";
import { reportSentryError } from "@/lib/observability/report";
import {
  chequeCaseDefaults,
  EVIDENCE_NAME_CHECKS,
  maskedAccountLabel,
} from "@/lib/payments/payouts/evidence-case";
import prisma from "@/lib/prisma";
import { caseKeyOf } from "@/lib/support/case-key";
import { createOrReuseSupportCase } from "@/lib/support/case-service";

interface RouteParams {
  params: Promise<{ id: string }>;
}

const caseAnswer = (caseId: string, reused: boolean) =>
  NextResponse.json({
    caseKey: caseKeyOf({ kind: "case", id: caseId }),
    reused,
  });

export async function POST(_req: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const userId = session.user.id;
    const { id } = await params;
    const malformed = malformedIdResponse(id);
    if (malformed) return malformed;

    const account = await prisma.payoutAccount.findFirst({
      where: { id, expertProfile: { userId } },
      select: {
        id: true,
        expertProfileId: true,
        accountType: true,
        upiId: true,
        ifscCode: true,
        accountNumberLast4: true,
        nameCheck: true,
        nameEvidenceCaseId: true,
      },
    });
    if (!account) {
      return NextResponse.json(
        { error: "Payout account not found" },
        { status: 404 },
      );
    }
    if (
      account.nameCheck === null ||
      !EVIDENCE_NAME_CHECKS.includes(account.nameCheck)
    ) {
      return NextResponse.json(
        {
          error:
            "This account's name doesn't need a document, so there is no case to open.",
          code: "NO_DOCUMENT_NEEDED",
        },
        { status: 409 },
      );
    }

    // A case already linked to this account and still open is the one to use.
    if (account.nameEvidenceCaseId) {
      const open = await prisma.supportCase.findFirst({
        where: {
          id: account.nameEvidenceCaseId,
          requesterUserId: userId,
          closedAt: null,
          deletedAt: null,
        },
        select: { id: true },
      });
      if (open) return caseAnswer(open.id, true);
    }

    const result = await createOrReuseSupportCase({
      ...chequeCaseDefaults(account.id, maskedAccountLabel(account)),
      category: "PAN_CARD_MISMATCH",
      ownershipScope: "PERSONAL",
      requesterUserId: userId,
      submitterUserId: userId,
      activeChannel: "HUMAN",
      initialSender: "USER",
      initialAuthorUserId: userId,
    });
    const caseId = result.supportCase.id;
    // Its own write, after the case: if it fails the case stays unlinked, and the next press links it.
    await prisma.payoutAccount.updateMany({
      where: {
        id: account.id,
        expertProfileId: account.expertProfileId,
        nameEvidenceCaseId: account.nameEvidenceCaseId,
      },
      data: { nameEvidenceCaseId: caseId },
    });
    return caseAnswer(caseId, result.reused);
  } catch (error) {
    reportSentryError(error, {
      subsystem: "consultant",
      op: "POST /api/consultant/payout-accounts/[id]/evidence-case",
    });
    return NextResponse.json(
      { error: "Could not open the case for this account. Try again." },
      { status: 500 },
    );
  }
}
