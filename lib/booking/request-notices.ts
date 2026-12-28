/**
 * The notices for a new booking request: the expert's bell and email, and a
 * bell for the operators of the organisation that will pay. Read and rendered
 * before the request's transaction, staged inside it keyed by the request, and
 * flushed by the caller after the commit.
 */
import type { Tx } from "@/lib/prisma";
import { prepareNewBookingRequestEmail } from "@/lib/email/senders/booking";
import {
  screenPreparedEmails,
  stageScreenedEmails,
  type ScreenedRecipientEmails,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import {
  prepareNewBookingRequestBell,
  stagePreparedBells,
  type PreparedBell,
  type StagedTrigger,
} from "@/lib/novu";
import { notificationScope } from "@/lib/novu/workflows";
import { orgUnscheduledHref } from "@/lib/novu/resolve-href";
import { payingOrgOperatorIds } from "./org-operators";

export interface PreparedRequestNotices {
  bells: PreparedBell[];
  /** Bells that open the organisation's own list, so they name no request. */
  operatorBells: PreparedBell[];
  emails: ScreenedRecipientEmails;
}

export interface StagedRequestNotices {
  bells: StagedTrigger[];
  emails: StagedRecipientEmail[];
}

/** Reads and renders the notices before the transaction; writes nothing. */
export async function prepareNewRequestNotices(args: {
  expertUserId: string;
  learnerUserId: string;
  expertName: string;
  learnerName: string;
  planTitle: string;
  /** The organisation that will pay, or null. */
  organizationId: string | null;
  startsAt: Date;
  respondBy: Date;
  reviewUrl: string;
}): Promise<PreparedRequestNotices> {
  const bell = {
    ...notificationScope(args.organizationId),
    learnerName: args.learnerName,
    planTitle: args.planTitle,
    appointmentType: "CONSULTATION" as const,
    requestedDateTime: args.startsAt.toISOString(),
    dashboardUrl: args.reviewUrl,
  };
  const bells = await prepareNewBookingRequestBell(args.expertUserId, bell);
  const operatorBells = args.organizationId
    ? await operatorRequestBells(args.organizationId, args, bell)
    : [];
  const prepared = await prepareNewBookingRequestEmail({
    // The dedupe key is set when the rows are staged, once the request exists.
    requestId: "pending",
    expertUserId: args.expertUserId,
    expertName: args.expertName,
    learnerName: args.learnerName,
    planTitle: args.planTitle,
    appointmentType: "CONSULTATION",
    requestedAt: args.startsAt,
    respondBy: args.respondBy,
    reviewUrl: args.reviewUrl,
  });
  return {
    bells,
    operatorBells,
    emails: await screenPreparedEmails(prepared),
  };
}

async function operatorRequestBells(
  organizationId: string,
  parties: { expertUserId: string; learnerUserId: string },
  bell: Parameters<typeof prepareNewBookingRequestBell>[1],
): Promise<PreparedBell[]> {
  const operators = await payingOrgOperatorIds(organizationId, [
    parties.expertUserId,
    parties.learnerUserId,
  ]);
  const prepared: PreparedBell[] = [];
  for (const operator of operators) {
    prepared.push(
      ...(await prepareNewBookingRequestBell(operator, {
        ...bell,
        dashboardUrl: orgUnscheduledHref(organizationId),
      })),
    );
  }
  return prepared;
}

/** Stages the prepared notices on the request's transaction: one insert per table. */
export async function stageNewRequestNotices(
  tx: Pick<Tx, "notificationOutbox" | "emailOutbox">,
  consultationId: string,
  prepared: PreparedRequestNotices,
): Promise<StagedRequestNotices> {
  // Keyed to the request: a retry that reaches the insert again stages nothing new.
  const dedupeKey = `booking-request:${consultationId}`;
  const bells = await stagePreparedBells(tx, [
    ...prepared.bells.map((bell) => ({
      ...bell,
      payload: { ...bell.payload, requestId: consultationId },
      dedupeKey,
    })),
    ...prepared.operatorBells.map((bell) => ({ ...bell, dedupeKey })),
  ]);
  const emails = await stageScreenedEmails(
    tx,
    prepared.emails,
    `request:${consultationId}`,
  );
  return { bells, emails };
}
