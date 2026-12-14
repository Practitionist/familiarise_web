/**
 * GET /api/organizations/[orgId]/activity
 *
 * Read-only view over `OrgAuditLog` for a single organization. The audit
 * log is the central event feed for every mutation against the org — it
 * gets written inside the same transaction as the mutation it records
 * (see the 9a-9g routes), so this endpoint is the canonical "what
 * happened" surface for admins.
 *
 * Filters:
 *   category=MEMBER|CONTRACT|PROGRAM|WALLET|INVOICE|PAYOUT|SETTINGS|CONSENT|SYSTEM
 *   action=<string literal from AUDIT_ACTIONS>
 *   actorOrgMembershipId=<uuid>
 *   from=ISO-8601 (inclusive lower bound)
 *   to=ISO-8601   (exclusive upper bound)
 *   limit=1..200  (default 50)
 *   cursor=<id>   (for reverse-chronological pagination)
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { auditRowScope } from "@/lib/enterprise/audit-visibility";
import { sanitizeAuditDetails } from "@/lib/enterprise/audit-sanitize";
import { describeAuditRows } from "@/lib/enterprise/audit-describe";
import { resolveViewerZone } from "@/lib/time/viewer-zone";

const CategorySchema = z.enum([
  "MEMBER",
  "CONTRACT",
  "PROGRAM",
  "WALLET",
  "INVOICE",
  "PAYOUT",
  "SETTINGS",
  "CONSENT",
  "SYSTEM",
]);

const QuerySchema = z.object({
  category: CategorySchema.optional(),
  action: z.string().min(1).max(128).optional(),
  actorOrgMembershipId: z.string().uuid().optional(),
  targetOrgMembershipId: z.string().uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // #1527 P0-4 — activity.read (OWNER, MAINTAINER, MANAGER); the MANAGER
  // rank floor admitted BILLING_ADMIN. Rows follow the Audit page's category
  // split, so MANAGER gets no money rows.
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "activity.read",
  });
  if (access.error) return access.error;
  const rowScope = auditRowScope(access.member.role) ?? {};

  const url = new URL(req.url);
  const parsedQuery = QuerySchema.safeParse(
    Object.fromEntries(url.searchParams.entries()),
  );
  if (!parsedQuery.success) {
    return NextResponse.json(
      { error: "Invalid query", detail: parsedQuery.error.flatten() },
      { status: 400 },
    );
  }
  const q = parsedQuery.data;

  const rows = await prisma.orgAuditLog.findMany({
    where: {
      organizationId: orgId,
      AND: [rowScope],
      ...(q.category && { category: q.category }),
      ...(q.action && { action: q.action }),
      ...(q.actorOrgMembershipId && {
        actorOrgMembershipId: q.actorOrgMembershipId,
      }),
      ...(q.targetOrgMembershipId && {
        targetOrgMembershipId: q.targetOrgMembershipId,
      }),
      ...(q.from || q.to
        ? {
            createdAt: {
              ...(q.from && { gte: q.from }),
              ...(q.to && { lt: q.to }),
            },
          }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    take: q.limit + 1,
    ...(q.cursor && { cursor: { id: q.cursor }, skip: 1 }),
  });

  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;
  const nextCursor = hasMore ? (page[page.length - 1]?.id ?? null) : null;

  // The same words as the Audit page: no id, raw code or engineering detail leaves the org surface.
  const descriptions = await describeAuditRows(
    page,
    resolveViewerZone({ userTimezone: access.session.user.timezone }),
  );
  return NextResponse.json({
    data: page.map((r, i) => ({
      ...r,
      description: descriptions[i] ?? r.description,
      details: sanitizeAuditDetails(r.details),
    })),
    pagination: { hasMore, nextCursor, limit: q.limit },
  });
}
