import type { Tx } from "@/lib/prisma";
import type { RequiredNoticeKind } from "@/lib/notifications/required-notices";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { supportRequestHref } from "@/lib/novu/resolve-href";
import { caseKeyOf } from "./case-key";

/** Stages a support-case update bell for the recipients, on the caller's transaction. */
export async function stageCaseNotice(
  tx: Tx,
  supportCase: {
    id: string;
    referenceNumber: string;
    title: string;
    organizationId: string | null;
  },
  recipients: string[],
  message: string,
  key: string,
  required?: RequiredNoticeKind,
) {
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.SUPPORT_TICKET_UPDATE,
    recipients,
    ...(required ? { required } : {}),
    dedupeKey: key,
    entityRef: key,
    payload: {
      ticketId: supportCase.id,
      reference: supportCase.referenceNumber,
      ticketTitle: supportCase.title,
      status: message,
      dashboardUrl: supportRequestHref(
        caseKeyOf({ kind: "case", id: supportCase.id }),
        supportCase.organizationId,
      ),
      ...notificationScope(supportCase.organizationId),
    },
  });
}

/** Told to the appellant when the operator who made the decision under appeal decided it; information only. */
export const SELF_REVIEW_APPEAL_NOTICE =
  "This appeal was reviewed by the same officer who made the original decision. If you remain dissatisfied, you may raise a consumer complaint with the National Consumer Helpline (https://consumerhelpline.gov.in) or a consumer commission (https://e-jagriti.gov.in), or appeal a grievance under the IT intermediary rules to the Grievance Appellate Committee (https://gac.gov.in).";

/** A decision notice's text, with the self-review notice when the appeal's own decider decided it. */
export function decisionNoticeText(message: string, selfReview: boolean) {
  if (!selfReview) return message;
  const sentence = message.endsWith(".") ? message : `${message}.`;
  return `${sentence} ${SELF_REVIEW_APPEAL_NOTICE}`;
}
