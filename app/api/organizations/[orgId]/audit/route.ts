/**
 * GET /api/organizations/[orgId]/audit
 *
 * Cursor-paginated audit log browser for MAINTAINER+ roles. Supports
 * category / action / actor / freetext / date-range filters. Used by
 * the audit viewer page at `/dashboard/organization/[orgId]/audit`.
 *
 * Pagination is cursor-based on `(createdAt DESC, id DESC)` — the
 * existing `@@index([organizationId, createdAt])` and
 * `@@index([organizationId, category, createdAt])` cover the hot
 * filters without a new index.
 *
 * Freetext search (`q=` param) hits `description` via ILIKE. The
 * `details` JSON isn't indexed and would require a GIN index to
 * search efficiently — out of scope; `q` is description-only.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { OrgAuditCategory, Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { sanitizeAuditDetails } from "@/lib/enterprise/audit-sanitize";
import { describeAuditRows } from "@/lib/enterprise/audit-describe";
import {
  auditActorWhere,
  auditRowScope,
  PLATFORM_ACTOR_PREFIX,
} from "@/lib/enterprise/audit-visibility";
import { auditFilterOptions } from "@/lib/enterprise/audit-filter-options";
import { resolveViewerZone } from "@/lib/time/viewer-zone";
import { isId } from "@/schemas/common/id";

// Derived from Prisma so a new category (WEBHOOK) can't drift out of the
// filter again (#1527 3c); the row scope still applies the money/ops split.
const CategorySchema = z.nativeEnum(OrgAuditCategory);

const QuerySchema = z.object({
  // Multi-select filters are supplied as comma-separated lists so the
  // URL stays readable + bookmarkable by support. Empty = no filter.
  categories: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    )
    .pipe(z.array(CategorySchema)),
  actions: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    ),
  actorOrgMembershipId: z.string().optional(),
  // One program's history, the row that replaced another program included.
  programId: z.string().uuid().optional(),
  q: z.string().max(200).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  // `1` answers with the Who and Action filter values instead of rows.
  options: z.enum(["1"]).optional(),
  // Cursor = base64 of `<iso>|<id>` from the last row returned.
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // audit.read — same matrix entry as the sidebar + page gate. Rows are then
  // scoped per category grant: SUPPORT/MANAGER never get a money row,
  // BILLING_ADMIN gets only money rows (#1527 P0-6).
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "audit.read",
  });
  if (access.error) return access.error;
  const rowScope = auditRowScope(access.member.role) ?? {};

  const url = new URL(req.url);
  const parsed = QuerySchema.safeParse(
    Object.fromEntries(url.searchParams.entries()),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid query", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const q = parsed.data;
  if (q.options) {
    return NextResponse.json(await auditFilterOptions(orgId, rowScope));
  }

  // Decode cursor (iso|id). Invalid cursors are silently ignored —
  // caller gets page 1 instead of a 400, which is friendlier for
  // shared/bookmarked URLs where the cursor may be stale.
  let cursorAt: Date | null = null;
  let cursorId: string | null = null;
  if (q.cursor) {
    try {
      const decoded = Buffer.from(q.cursor, "base64").toString("utf-8");
      const [iso, id] = decoded.split("|");
      if (iso && id) {
        const d = new Date(iso);
        if (!Number.isNaN(d.getTime())) {
          cursorAt = d;
          cursorId = id;
        }
      }
    } catch {
      // ignore — fall through to no-cursor
    }
  }

  const where: Prisma.OrgAuditLogWhereInput = {
    organizationId: orgId,
    AND: [rowScope],
    ...(q.categories.length > 0 ? { category: { in: q.categories } } : {}),
    ...(q.actions.length > 0 ? { action: { in: q.actions } } : {}),
    ...(q.actorOrgMembershipId ? auditActorWhere(q.actorOrgMembershipId) : {}),
    ...(q.from || q.to
      ? {
          createdAt: {
            ...(q.from ? { gte: q.from } : {}),
            ...(q.to ? { lte: q.to } : {}),
          },
        }
      : {}),
    ...(q.q
      ? { description: { contains: q.q, mode: "insensitive" as const } }
      : {}),
    ...(cursorAt && cursorId
      ? {
          OR: [
            { createdAt: { lt: cursorAt } },
            {
              createdAt: cursorAt,
              id: { lt: cursorId },
            },
          ],
        }
      : {}),
  };

  if (q.programId) {
    const about = ["programId", "successorProgramId"].map((key) => ({
      details: { path: [key], equals: q.programId },
    }));
    where.AND = [rowScope, { OR: about }];
  }

  const rows = await prisma.orgAuditLog.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit + 1, // peek one extra to detect if more exist
    select: {
      id: true,
      organizationId: true,
      category: true,
      action: true,
      description: true,
      details: true,
      actorOrgMembershipId: true,
      targetOrgMembershipId: true,
      createdAt: true,
    },
  });

  const hasMore = rows.length > q.limit;
  const pageRows = hasMore ? rows.slice(0, q.limit) : rows;

  const nextCursor =
    hasMore && pageRows.length > 0
      ? Buffer.from(
          `${pageRows[pageRows.length - 1].createdAt.toISOString()}|${pageRows[pageRows.length - 1].id}`,
          "utf-8",
        ).toString("base64")
      : null;

  // Resolve actor + target membership labels in a single query so the
  // viewer can render human-readable names without N+1.
  const orgMembershipIds = Array.from(
    new Set([
      ...pageRows
        .map((r) => r.actorOrgMembershipId)
        // A platform admin's stub id is a label, not a membership.
        .filter((v): v is string => !!v && isId(v)),
      ...pageRows
        .map((r) => r.targetOrgMembershipId)
        .filter((v): v is string => !!v),
    ]),
  );

  const members = orgMembershipIds.length
    ? await prisma.orgMembership.findMany({
        where: { id: { in: orgMembershipIds }, organizationId: orgId },
        select: {
          id: true,
          role: true,
          user: { select: { name: true, email: true } },
        },
      })
    : [];

  const memberMap = new Map(
    members.map((m) => [m.id, { role: m.role, user: m.user }]),
  );

  // Descriptions in words (names, money, viewer-zone dates) and `details`
  // without engineering keys; the stored row stays as written.
  const descriptions = await describeAuditRows(
    pageRows,
    resolveViewerZone({ userTimezone: access.session.user.timezone }),
  );
  return NextResponse.json({
    rows: pageRows.map((r, i) => ({
      id: r.id,
      category: r.category,
      action: r.action,
      description: descriptions[i] ?? r.description,
      details: sanitizeAuditDetails(r.details),
      createdAt: r.createdAt.toISOString(),
      actor: r.actorOrgMembershipId
        ? (memberMap.get(r.actorOrgMembershipId) ?? null)
        : null,
      // #1762-2 — platform admins act through a stub membership with no row,
      // so `actor` is null for them too; say who it was instead of "System".
      actorKind: auditActorKind(r.actorOrgMembershipId, memberMap),
      target: r.targetOrgMembershipId
        ? (memberMap.get(r.targetOrgMembershipId) ?? null)
        : null,
    })),
    nextCursor,
  });
}

function auditActorKind(
  actorOrgMembershipId: string | null,
  memberMap: Map<string, unknown>,
): "member" | "platform_admin" | "former_member" | "system" {
  if (!actorOrgMembershipId) return "system";
  if (actorOrgMembershipId.startsWith(PLATFORM_ACTOR_PREFIX)) {
    return "platform_admin";
  }
  return memberMap.has(actorOrgMembershipId) ? "member" : "former_member";
}
