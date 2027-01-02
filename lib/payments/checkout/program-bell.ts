// Rings an org-programme bell after the checkout transaction settles, never
// from inside it.

import { scheduleAfter } from "@/lib/api/after-safe";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { notifyOrgProgramCapNear } from "@/lib/novu/org-workflows";
import { sendOrgOperationalEmail } from "@/lib/email/senders/money";
import { tellSponsorLimitRefused } from "@/lib/payments/checkout/limit-refused-notice";
import { getAppUrl } from "@/lib/url";

/**
 * Tells of one programme's limit once checkout's transaction has settled: a refusal to the sponsor, and a limit nearly
 * used up to the member and the sponsor. A booking never fails because a notice did not go out.
 */
export async function dispatchProgramBell(
  programAssignmentId: string,
  bell:
    | { kind: "EXHAUSTED" }
    | {
        kind: "CAP_NEAR";
        engagementsUsed: number;
        cap: number;
        usedPct: number;
      },
): Promise<void> {
  if (bell.kind === "EXHAUSTED") {
    await tellSponsorLimitRefused(programAssignmentId);
    return;
  }
  await scheduleAfter(async () => {
    try {
      // join-loading: allow webhook, job, sweep or post-commit notify read, not on a request path
      const ctx = await prisma.programAssignment.findUnique({
        where: { id: programAssignmentId },
        select: {
          orgMembership: {
            select: {
              userId: true,
              user: { select: { name: true, email: true } },
            },
          },
          program: {
            select: {
              name: true,
              contract: {
                select: {
                  organizationId: true,
                  organization: { select: { name: true } },
                },
              },
            },
          },
        },
      });
      if (!ctx) return;
      const orgId = ctx.program.contract.organizationId;
      const orgName = ctx.program.contract.organization.name;
      const programName = ctx.program.name;
      const assigneeName =
        ctx.orgMembership.user.name ?? ctx.orgMembership.user.email;
      const dashboardUrl = `/dashboard/organization/${orgId}/programs`;
      const actionUrl = `${getAppUrl()}${dashboardUrl}`;
      const operatorRows = prisma.orgMembership?.findMany
        ? await prisma.orgMembership.findMany({
            where: {
              organizationId: orgId,
              status: "ACTIVE",
              role: { in: ["OWNER", "MAINTAINER"] },
            },
            select: { userId: true },
          })
        : [];
      const recipientUserIds = Array.from(
        new Set([
          ctx.orgMembership.userId,
          ...operatorRows.map((r) => r.userId),
        ]),
      );
      const common = {
        orgName,
        programName,
        assigneeName,
        dashboardUrl,
      };
      const settled = await Promise.allSettled([
        notifyOrgProgramCapNear(orgId, ctx.orgMembership.userId, {
          ...common,
          engagementsUsed: bell.engagementsUsed,
          cap: bell.cap,
          usedPct: bell.usedPct,
        }),
        sendOrgOperationalEmail({
          recipientUserIds,
          organizationId: orgId,
          orgName,
          kind: "PROGRAM_CAP_NEAR",
          programName,
          assigneeName,
          engagementsUsed: bell.engagementsUsed,
          cap: bell.cap,
          usedPct: bell.usedPct,
          actionUrl,
        }),
      ]);
      for (const outcome of settled) {
        if (outcome.status === "rejected") {
          console.error("[notifyOrgProgramCapNear] failed:", outcome.reason);
          reportSentryError(outcome.reason, {
            subsystem: "payments",
            level: "warning",
          });
        }
      }
    } catch (notifyErr) {
      console.error("[notifyOrgProgramCapNear] failed:", notifyErr);
      reportSentryError(notifyErr, {
        subsystem: "payments",
        level: "warning",
      });
    }
  }, "notifyOrgProgramCapNear");
}
