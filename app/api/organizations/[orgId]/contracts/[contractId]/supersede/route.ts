/**
 * POST /api/organizations/[orgId]/contracts/[contractId]/supersede
 *
 * #779 §A — contracts are immutable once in use (terms lock at signing); the
 * only way to change them is to SUPERSEDE: mint a successor with the new terms,
 * re-point the programs, and retire the old row with the chain recorded.
 *   AMENDMENT — mid-term change: successor starts now, old → TERMINATED.
 *   RENEWAL   — one more term:   successor starts now and ends a term after
 *               the old end, old → EXPIRED. A future start is refused, since
 *               the old contract closes at once.
 * A licence keeps its fee here; only the platform changes it
 * (lib/enterprise/replace-contract.ts).
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  announceReplacedContract,
  replaceContractInTx,
} from "@/lib/enterprise/replace-contract";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { SupersedeContractBodySchema } from "@/schemas/contracts";

export async function POST(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; contractId: string }>;
  },
) {
  const { orgId, contractId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "contracts.manage",
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);
  const parsed = SupersedeContractBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  try {
    // Retried on a deadlock with a job that locks the contract before its licence.
    const replaced = await withSerializableRetry(() =>
      prisma.$transaction(
        (tx) =>
          replaceContractInTx(tx, {
            orgId,
            contractId,
            body,
            actorOrgMembershipId: access.member.id,
            org: access.org,
            setsLicenceFee: false,
          }),
        { maxWait: 10_000, timeout: 15_000 },
      ),
    );
    await announceReplacedContract(orgId, body.reason, replaced);

    return NextResponse.json(
      { contract: replaced.successor, supersededContractId: contractId },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof Error && "httpStatus" in err) {
      const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
      const code = "code" in err ? err.code : undefined;
      const detail = err instanceof OpsRefusal ? err.detail : undefined;
      return NextResponse.json(
        { error: err.message, ...(code ? { code } : {}), ...detail },
        { status },
      );
    }
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    throw err;
  }
}
