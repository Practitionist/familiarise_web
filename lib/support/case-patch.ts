import prisma from "@/lib/prisma";
import { stageSupportTicketUpdateEmail } from "@/lib/email/senders/people";
import { notifySupportTicketUpdate } from "@/lib/novu";
import { supportTicketStatusLabel } from "@/lib/novu/humanize";
import { supportRequestHref } from "@/lib/novu/resolve-href";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { notificationScope } from "@/lib/novu/workflows";
import { caseCorrespondentIds } from "@/lib/support/case-access";
import { caseKeyOf } from "@/lib/support/case-key";
import {
  patchSupportCaseLifecycle,
  type HoldReleaseGrant,
  type PatchSupportCaseInput,
} from "@/lib/support/case-service";
import { stageExternalRequesterEmail } from "@/lib/support/external-requester";

type PatchResult = Awaited<ReturnType<typeof patchSupportCaseLifecycle>>;
type PatchedCase = Extract<PatchResult, { ok: true }>["supportCase"];

/** Tells the case's parties its status changed: a bell and an email each, or one email to an outside requester. */
async function notifyStatusChange(updated: PatchedCase) {
  const current = await prisma.supportCase.findUnique({
    where: { id: updated.id },
  });
  if (!current) return;
  const statusLabel = supportTicketStatusLabel(updated.status);
  const entity = `case-status:${updated.id}:${updated.status}:${updated.updatedAt.getTime()}`;
  if (current.externalRequesterEmail) {
    const email = await stageExternalRequesterEmail({
      caseId: updated.id,
      reference: updated.referenceNumber,
      to: current.externalRequesterEmail,
      subject: `Support update — ${updated.referenceNumber}`,
      text: `Reference: ${updated.referenceNumber}. Status: ${statusLabel}.`,
      emailType: "SUPPORT_TICKET_UPDATE",
      entityRef: entity,
    });
    await flushNotificationsAfter(
      {
        bells: [],
        emails: [{ rows: [email], emailType: "SUPPORT_TICKET_UPDATE" }],
      },
      "support.case.patch",
    );
    return;
  }
  const recipients = await caseCorrespondentIds(current);
  const dashboardUrl = supportRequestHref(
    caseKeyOf({ kind: "case", id: updated.id }),
    updated.organizationId,
  );
  const staged = await Promise.all(
    recipients.map(async (recipientId) => {
      const [bellResult, emailRows] = await Promise.all([
        notifySupportTicketUpdate(
          recipientId,
          {
            ticketId: updated.id,
            reference: updated.referenceNumber,
            ticketTitle: updated.title,
            status: statusLabel,
            statusCode: updated.status,
            dashboardUrl,
            ...notificationScope(updated.organizationId),
          },
          `${entity}:${recipientId}`,
          { deferAttempt: true },
        ),
        stageSupportTicketUpdateEmail(prisma, {
          ticketId: updated.id,
          ownerUserId: recipientId,
          reference: updated.referenceNumber,
          title:
            current.ownershipScope === "PERSONAL"
              ? updated.title
              : "Organization support case",
          statusCode:
            updated.status === "ESCALATED" ? "IN_PROGRESS" : updated.status,
          statusLabel,
          ticketUrl: dashboardUrl,
        }),
      ]);
      return { stagedBell: bellResult?.staged ?? null, emailRows };
    }),
  );
  await flushNotificationsAfter(
    {
      bells: staged.flatMap((r) => (r.stagedBell ? [r.stagedBell] : [])),
      emails: staged.map((r) => ({
        rows: r.emailRows,
        emailType: "SUPPORT_TICKET_UPDATE",
      })),
    },
    "support.case.patch",
  );
}

/**
 * The one staff write on a case's status, priority, assignee or legal hold: the
 * audited lifecycle patch, then the status notice. A single case and each case
 * of an inbox batch both go through here.
 */
export async function patchCaseAndNotify(
  input: PatchSupportCaseInput,
  grant: HoldReleaseGrant,
  now: Date = new Date(),
): Promise<PatchResult> {
  const result = await patchSupportCaseLifecycle(input, now, grant);
  if (
    result.ok &&
    !result.resolutionNoticed &&
    result.previousStatus !== result.supportCase.status
  )
    await notifyStatusChange(result.supportCase);
  return result;
}
