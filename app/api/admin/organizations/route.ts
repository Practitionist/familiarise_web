/**
 * GET /api/admin/organizations
 *
 * The back-office organisation list: every organisation, the ones waiting on
 * an operator (`view=needs-action`), or the verification queue
 * (`queue=verification`), filtered by status and searched by name, slug,
 * billing email, claimed domain, GSTIN and owner email.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { OrgStatus, type Prisma } from "@prisma/client";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readPageParams } from "@/lib/backoffice/list-paging";
import {
  ORG_LIST_SELECT,
  orgNeedsActionWhere,
  orgSearchWhere,
  toOrgListItem,
} from "@/lib/backoffice/org-list";
import { ORG_AWAITING_VERIFICATION_WHERE } from "@/lib/backoffice/queue-predicates";
import { frozenWalletAccountIds } from "@/lib/payments/wallet-freeze";
import prisma from "@/lib/prisma";

const statusSchema = z.nativeEnum(OrgStatus).optional();

interface ListView {
  status: OrgStatus | undefined;
  /** The Verification page's Organizations tab and its nav badge. */
  verificationQueue: boolean;
  /** Set for the Needs action view: the billing accounts whose wallet is frozen. */
  frozenBillingAccountIds: readonly string[] | null;
}

/** The view's own filter: one queue, or the status the operator picked. */
function viewWhere(view: ListView): Prisma.OrganizationWhereInput {
  if (view.verificationQueue) return ORG_AWAITING_VERIFICATION_WHERE;
  const status = view.status ? { status: view.status } : {};
  if (!view.frozenBillingAccountIds) return status;
  return { ...status, ...orgNeedsActionWhere(view.frozenBillingAccountIds) };
}

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("organizations.manage");
  if (auth.error) return auth.error;

  const url = new URL(req.url);
  const status = statusSchema.safeParse(
    url.searchParams.get("status") ?? undefined,
  );
  if (!status.success) {
    return NextResponse.json(
      { error: "Unknown organization status", code: "INVALID_STATUS" },
      { status: 400 },
    );
  }
  const verificationQueue = url.searchParams.get("queue") === "verification";
  const needsAction =
    !verificationQueue && url.searchParams.get("view") === "needs-action";
  const search = url.searchParams.get("search")?.trim() ?? "";
  const { page, limit, skip } = readPageParams(url.searchParams, 25);

  // Only the Needs action view names a frozen wallet, so only it reads the freezes.
  const frozenBillingAccountIds = needsAction
    ? await frozenWalletAccountIds(prisma)
    : null;
  const where: Prisma.OrganizationWhereInput = {
    AND: [
      viewWhere({
        status: status.data,
        verificationQueue,
        frozenBillingAccountIds,
      }),
      ...(search ? [orgSearchWhere(search)] : []),
    ],
  };

  const [total, organizations] = await Promise.all([
    prisma.organization.count({ where }),
    prisma.organization.findMany({
      relationLoadStrategy: "join",
      where,
      select: ORG_LIST_SELECT,
      orderBy: [{ status: "asc" }, { createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
  ]);

  const frozen = frozenBillingAccountIds && new Set(frozenBillingAccountIds);
  return NextResponse.json({
    data: organizations.map((row) => toOrgListItem(row, frozen)),
    pagination: { total, page, limit, pages: Math.ceil(total / limit) },
  });
}
