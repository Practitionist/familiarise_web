import type {
  SupportCaseOwnership,
  SupportCaseStatus,
  PlatformRole,
} from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";
import { PRIVACY_COMPLAINT_CATEGORY } from "./case-topic";

/**
 * Personal-case categories that complain about an organization or its people,
 * or report a safety risk; organization views count them but never show who raised them.
 */
export const ORG_SENSITIVE_PERSONAL_CATEGORIES = [
  "ORG_ADMIN_DISPUTE",
  "QUALITY_COMPLAINT",
  "SAFETY_CONCERN",
  "CONDUCT_REMOVAL",
  "GRIEVANCE",
  PRIVACY_COMPLAINT_CATEGORY,
  "EXPERT_NO_SHOW",
  "EXPERT_LATE",
  "SESSION_ENDED_EARLY",
  "SESSION_QUALITY_POOR",
  "WRONG_EXPERT",
] as const;

export function caseOwnershipPermission(
  scope: SupportCaseOwnership,
): OrgSurface | null {
  if (scope === "ORG_OPERATIONS") return "supportCases.operations.manage";
  if (scope === "ORG_BILLING") return "supportCases.billing.manage";
  return null;
}

export async function canCorrespondOnCase(
  supportCase: {
    externalRequesterEmail?: string | null;
    ownershipScope: SupportCaseOwnership;
    organizationId: string | null;
    submitterUserId: string;
    requesterUserId: string;
  },
  viewer: { userId: string; role: PlatformRole | null },
  db: Pick<Tx, "orgMembership"> = prisma,
): Promise<boolean> {
  if (hasBackofficePermission(viewer.role, "tickets.manage")) return true;
  if (supportCase.externalRequesterEmail) return false;
  const permission = caseOwnershipPermission(supportCase.ownershipScope);
  if (!permission) return viewer.userId === supportCase.submitterUserId;
  if (!supportCase.organizationId) return false;
  const member = await db.orgMembership.findUnique({
    where: {
      userId_organizationId: {
        userId: viewer.userId,
        organizationId: supportCase.organizationId,
      },
    },
    select: { role: true, status: true },
  });
  return member?.status === "ACTIVE" && hasOrgPermission(member, permission);
}

export async function caseCorrespondentIds(
  supportCase: {
    ownershipScope: SupportCaseOwnership;
    organizationId: string | null;
    submitterUserId: string;
    externalRequesterEmail?: string | null;
  },
  db: Pick<Tx, "orgMembership"> = prisma,
): Promise<string[]> {
  if (supportCase.externalRequesterEmail) return [];
  const permission = caseOwnershipPermission(supportCase.ownershipScope);
  if (!permission) return [supportCase.submitterUserId];
  if (!supportCase.organizationId) return [];
  const members = await db.orgMembership.findMany({
    where: { organizationId: supportCase.organizationId, status: "ACTIVE" },
    select: { userId: true, role: true },
  });
  return members
    .filter((member) => hasOrgPermission(member, permission))
    .map((member) => member.userId);
}

/**
 * The cases a viewer may list, and whether they may correspond on each row.
 * The subject of a case someone else filed sees it (as a summary) in any scope.
 */
export async function visibleCaseAccess(viewer: {
  userId: string;
  role: PlatformRole | null;
}) {
  if (hasBackofficePermission(viewer.role, "tickets.manage"))
    return {
      where: { deletedAt: null },
      canCorrespond: (_row: CorrespondenceRow) => true,
    };
  const memberships = await prisma.orgMembership.findMany({
    where: { userId: viewer.userId, status: "ACTIVE" },
    select: { organizationId: true, role: true },
  });
  const holds = (surface: OrgSurface, organizationId: string | null) =>
    organizationId !== null &&
    memberships.some(
      (m) =>
        m.organizationId === organizationId && hasOrgPermission(m, surface),
    );
  return {
    where: {
      deletedAt: null,
      externalRequesterEmail: null,
      OR: [
        {
          ownershipScope: "PERSONAL" as const,
          OR: [
            { submitterUserId: viewer.userId },
            { requesterUserId: viewer.userId },
          ],
        },
        {
          requesterUserId: viewer.userId,
          NOT: { submitterUserId: viewer.userId },
        },
        ...memberships.flatMap((m) => [
          ...(hasOrgPermission(m, "supportCases.operations.manage")
            ? [
                {
                  ownershipScope: "ORG_OPERATIONS" as const,
                  organizationId: m.organizationId,
                },
              ]
            : []),
          ...(hasOrgPermission(m, "supportCases.billing.manage")
            ? [
                {
                  ownershipScope: "ORG_BILLING" as const,
                  organizationId: m.organizationId,
                },
              ]
            : []),
        ]),
      ],
    },
    canCorrespond: (row: CorrespondenceRow) => {
      const permission = caseOwnershipPermission(row.ownershipScope);
      return permission
        ? holds(permission, row.organizationId)
        : row.submitterUserId === viewer.userId;
    },
  };
}

interface CorrespondenceRow {
  ownershipScope: SupportCaseOwnership;
  organizationId: string | null;
  submitterUserId: string;
}

export async function visibleCaseWhere(viewer: {
  userId: string;
  role: PlatformRole | null;
}) {
  return (await visibleCaseAccess(viewer)).where;
}

export const ORG_FILED_CASE_TITLE = "Organization support case";

export interface OrgFiledCaseSummary {
  id: string;
  referenceNumber: string;
  status: SupportCaseStatus;
  category: string | null;
  createdAt: Date;
  organizationId: string | null;
  requesterUserId: string;
  submitterUserId: null;
  title: typeof ORG_FILED_CASE_TITLE;
  filedByOrganizationNotice: true;
}

/**
 * The one non-staff projection rule: a member who is the subject of a case
 * someone else filed, and cannot correspond on it, sees only a summary.
 */
export function projectCaseForViewer<
  T extends {
    id: string;
    referenceNumber: string;
    status: SupportCaseStatus;
    category: string | null;
    createdAt: Date;
    organizationId: string | null;
    requesterUserId: string;
    submitterUserId: string;
  },
>(
  row: T,
  viewerUserId: string,
  canCorrespond: boolean,
):
  | { summaryOnly: true; summary: OrgFiledCaseSummary }
  | {
      summaryOnly: false;
      row: T;
    } {
  if (canCorrespond || viewerUserId === row.submitterUserId)
    return { summaryOnly: false, row };
  return {
    summaryOnly: true,
    summary: {
      id: row.id,
      referenceNumber: row.referenceNumber,
      status: row.status,
      category: row.category,
      createdAt: row.createdAt,
      organizationId: row.organizationId,
      requesterUserId: row.requesterUserId,
      submitterUserId: null,
      title: ORG_FILED_CASE_TITLE,
      filedByOrganizationNotice: true,
    },
  };
}
