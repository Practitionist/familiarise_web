/**
 * A page of the Data permissions register: who each consent is from, and when
 * this organisation noted that they asked to stop, if their consent still stands.
 */
import { z } from "zod";

import prisma from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";

const Request = z.object({ purposeCode: z.string() });

export async function describeConsentRows<
  T extends {
    userId: string | null;
    purposeCodes: string[];
    grantedAt: Date;
    withdrawnAt: Date | null;
  },
>(orgId: string, rows: T[]) {
  const userIds = [...new Set(rows.flatMap((r) => r.userId ?? []))];
  const members = await prisma.orgMembership.findMany({
    where: { organizationId: orgId, userId: { in: userIds } },
    select: {
      id: true,
      userId: true,
      user: { select: { name: true, email: true } },
    },
  });
  const byUser = new Map(members.map((m) => [m.userId, m]));
  const requests = await prisma.orgAuditLog.findMany({
    where: {
      organizationId: orgId,
      action: AUDIT_ACTIONS.CONSENT.CONSENT_WITHDRAWAL_REQUESTED,
      targetOrgMembershipId: { in: members.map((m) => m.id) },
    },
    orderBy: { createdAt: "desc" },
    select: { targetOrgMembershipId: true, createdAt: true, details: true },
  });

  return rows.map((row) => {
    const member = byUser.get(row.userId ?? "");
    const asked =
      row.withdrawnAt === null
        ? requests.find((request) => {
            const details = Request.safeParse(request.details);
            return (
              request.targetOrgMembershipId === member?.id &&
              request.createdAt > row.grantedAt &&
              details.success &&
              row.purposeCodes.includes(details.data.purposeCode)
            );
          })
        : undefined;
    return {
      ...row,
      member: member?.user ?? null,
      askedAt: asked?.createdAt ?? null,
    };
  });
}
