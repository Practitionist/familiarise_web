/**
 * GET /api/organizations/[orgId]/support-threads
 *
 * #support-hub — ORG TRIAGE over members' per-appointment support threads.
 * Gated on `operations.read` (OWNER / MAINTAINER / MANAGER / SUPPORT).
 *
 * METADATA ONLY, by design: ADR 20
 * (docs/enterprise/20-iam-and-security/05-what-organisations-see.md) — an
 * organization sees that a session happened, never what happened in it, and a member's support conversation is
 * content (it contains their complaints). This endpoint selects an explicit
 * allowlist with NO messages, NO bodies, NO free text — the same discipline as
 * lib/api/scope/list-recordings.ts, pinned by
 * __tests__/security/org-scope-payload-allowlist.test.ts. The transcript
 * belongs to the participant and (once escalated) the platform's support team.
 *
 * A member's PERSONAL complaint about the organization or its delivery is
 * counted in `withheld`, never listed, so admins cannot tell who raised it.
 *
 * A case about whether a session took place is not even counted for an organisation
 * that only pays for that session until its verdict is final.
 *
 * Query params: `status`, `category`, `page`, `pageSize`.
 */

import { LIVE_ROW_FIRST } from "@/lib/appointments/occurrences";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { parsePagination } from "@/lib/enterprise/validators";
import { OrgIdParams } from "@/schemas/support";
import { parseRouteParams, supportError } from "@/lib/api/support-http";
import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { SupportThreadCategoryEnum } from "@/schemas/enums";
import {
  ORG_SENSITIVE_PERSONAL_CATEGORIES,
  caseOwnershipPermission,
} from "@/lib/support/case-access";
import { readPayerNoShowCases } from "@/lib/support/payer-no-show-cases";

const ORG_THREADS_ROUTE = "organizations.support-threads";

const SENSITIVE_PERSONAL: Prisma.SupportCaseWhereInput = {
  ownershipScope: "PERSONAL",
  category: { in: [...ORG_SENSITIVE_PERSONAL_CATEGORIES] },
};
// Spelled positively: a NULL category must stay listed, which NOT(...) drops.
const NOT_SENSITIVE_PERSONAL: Prisma.SupportCaseWhereInput = {
  OR: [
    { ownershipScope: { not: "PERSONAL" } },
    { category: null },
    { category: { notIn: [...ORG_SENSITIVE_PERSONAL_CATEGORIES] } },
  ],
};

const QuerySchema = z.object({
  status: z
    .enum(["OPEN", "IN_PROGRESS", "ESCALATED", "RESOLVED", "CLOSED"])
    .optional(),
  category: SupportThreadCategoryEnum.optional(),
});

// ADR-20 metadata allowlist. NOTHING here may be a message body or free text.
// The org-scope payload test fails if a content field joins this select.
const THREAD_METADATA_SELECT = {
  id: true,
  appointmentId: true,
  category: true,
  status: true,
  activeChannel: true,
  createdAt: true,
  lastMessageAt: true,
  resolvedAt: true,
  ownershipScope: true,
  requester: { select: { id: true, name: true } },
  appointment: {
    select: {
      appointmentType: true,
      occurrences: {
        orderBy: [LIVE_ROW_FIRST, { startsAt: "asc" as const }],
        take: 1,
        select: { startsAt: true, endsAt: true },
      },
      consultation: {
        select: { consultationPlan: { select: { title: true } } },
      },
      mentorship: {
        select: { mentorshipPlan: { select: { title: true } } },
      },
      webinar: { select: { webinarPlan: { select: { title: true } } } },
      class: { select: { classPlan: { select: { title: true } } } },
    },
  },
} satisfies Prisma.SupportCaseSelect;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const id = await parseRouteParams(OrgIdParams, params, {
    route: ORG_THREADS_ROUTE,
  });
  if (!id.ok) return id.response;
  const { orgId } = id.data;
  try {
    const access = await requireOrgAccess(orgId, {
      readOnly: true,
      permission: "operations.read",
    });
    if (access.error) return access.error;

    const url = new URL(req.url);
    const filters = QuerySchema.safeParse({
      status: url.searchParams.get("status") ?? undefined,
      category: url.searchParams.get("category") ?? undefined,
    });
    if (!filters.success) {
      return supportError({
        status: 400,
        code: "VALIDATION_FAILED",
        detail: filters.error.flatten(),
        context: { route: ORG_THREADS_ROUTE },
      });
    }
    const pagination = parsePagination(url);

    const asked: Prisma.SupportCaseWhereInput = {
      organizationId: orgId,
      deletedAt: null,
      appointmentId: { not: null },
      ...(filters.data.status ? { status: filters.data.status } : {}),
      ...(filters.data.category ? { category: filters.data.category } : {}),
    };
    const noShows = await readPayerNoShowCases(
      prisma,
      orgId,
      asked,
      new Date(),
    );
    const base: Prisma.SupportCaseWhereInput = {
      ...asked,
      id: { notIn: noShows.hiddenIds },
    };
    const where: Prisma.SupportCaseWhereInput = {
      AND: [base, NOT_SENSITIVE_PERSONAL],
    };

    const [threads, total, withheld] = await Promise.all([
      prisma.supportCase.findMany({
        where,
        orderBy: [
          { lastMessageAt: { sort: "desc", nulls: "last" } },
          { createdAt: "desc" },
        ],
        skip: (pagination.page - 1) * pagination.pageSize,
        take: pagination.pageSize,
        select: THREAD_METADATA_SELECT,
      }),
      prisma.supportCase.count({ where }),
      prisma.supportCase.count({ where: { AND: [base, SENSITIVE_PERSONAL] } }),
    ]);

    return NextResponse.json({
      data: threads.map((t) => {
        const permission = caseOwnershipPermission(t.ownershipScope);
        return {
          id: t.id,
          appointmentId: t.appointmentId,
          category: t.category,
          status: t.status,
          activeChannel: t.activeChannel,
          createdAt: t.createdAt,
          lastMessageAt: t.lastMessageAt ?? t.createdAt,
          resolvedAt: t.resolvedAt,
          ...(noShows.outcomes.has(t.id) && {
            outcome: noShows.outcomes.get(t.id),
          }),
          canCorrespond:
            permission !== null && hasOrgPermission(access.member, permission),
          member: t.requester,
          appointment: {
            appointmentType: t.appointment?.appointmentType,
            startsAt: t.appointment?.occurrences[0]?.startsAt ?? null,
            planTitle:
              t.appointment?.consultation?.consultationPlan?.title ??
              t.appointment?.mentorship?.mentorshipPlan?.title ??
              t.appointment?.webinar?.webinarPlan?.title ??
              t.appointment?.class?.classPlan?.title ??
              null,
          },
          // Deliberately NO transcript, NO last-message preview: metadata triage
          // only (ADR 20). The count of exchanges is operational metadata; their
          // content is not.
        };
      }),
      withheld: { sensitivePersonal: withheld },
      pagination: {
        page: pagination.page,
        perPage: pagination.pageSize,
        total,
        pages: Math.ceil(total / pagination.pageSize),
      },
    });
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: ORG_THREADS_ROUTE, action: "list", orgId },
    });
  }
}
