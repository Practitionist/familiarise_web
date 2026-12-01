/**
 * Verification housekeeping. Four sweeps in one daily job, each idempotent:
 *
 *   1. Unlinked uploads older than UNLINKED_UPLOAD_TTL_DAYS — the row and
 *      the object go; an upload nobody submitted is storage cost, not evidence.
 *   2. Documents of a verification decided (APPROVED or REJECTED) more than
 *      DECIDED_DOCUMENT_RETENTION_DAYS ago — the row and the object go.
 *   3. NEEDS_INFO requests unanswered for 7 days — one reminder email, stamped
 *      on `reminderSentAt` so it never repeats.
 *   4. NEEDS_INFO requests unanswered for 14 days — closed as REJECTED with a
 *      reason the consultant can act on; profile follows; decision email.
 *
 * Run daily by the cron ticker through the `sweep-verification` cleanup route.
 * See docs/onboarding/04-verification-lifecycle.md.
 */

import type { Prisma } from "@prisma/client";

import prisma from "../../lib/prisma";
import { daysBefore } from "@/lib/cron/retention-cutoff";
import { startDeadlineShare } from "@/lib/cron/run-deadline";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
// The leaf module, NOT `@/lib/supabase` — that one carries `server-only`,
// which a bare `tsx jobs/...` process cannot evaluate (#1270).
import { deleteAsset } from "@/lib/supabase-storage-core";
import { UNLINKED_UPLOAD_TTL_DAYS } from "@/lib/verification/documents";
import {
  attemptOnboardingEmail,
  stageVerificationDecidedEmail,
} from "@/lib/email";
import { attemptTrigger, notifyVerificationStatusChanged } from "@/lib/novu";

export const NEEDS_INFO_REMINDER_DAYS = 7;
export const NEEDS_INFO_CLOSE_DAYS = 14;
/** A decided verification's documents are kept this long after the decision. */
export const DECIDED_DOCUMENT_RETENTION_DAYS = 180;
export const NO_RESPONSE_REASON =
  "No response to the reviewer's request within 14 days. Submit again from Settings → Verification when you are ready.";

export interface SweepVerificationResult {
  unlinkedDeleted: number;
  decidedDeleted: number;
  /** Rows deleted whose object storage did not confirm gone; the storage reconciler's orphan sweep removes it. */
  objectsNotDeleted: number;
  remindersSent: number;
  staleClosed: number;
  errors: string[];
  success: boolean;
}

const BATCH = 200;
/** Documents deleted per page, and pages per run; the rest wait for the next run. */
const DOCUMENT_PAGE = 100;
const DOCUMENT_PAGES = 5;
/** The document arms start rows only in this share of the run's start budget; reminders and closures get the rest. */
const DOCUMENT_START_SHARE = 0.5;
const DOCUMENT_BUCKET = "documents";

/** Uploads no submission linked within UNLINKED_UPLOAD_TTL_DAYS. */
export function unlinkedUploadWhere(
  now: Date,
): Prisma.ProfileVerificationDocumentWhereInput {
  return {
    verificationId: null,
    uploadedAt: { lt: daysBefore(now, UNLINKED_UPLOAD_TTL_DAYS) },
  };
}

/**
 * Documents of a verification decided more than the retention window ago.
 * `reviewedAt` is the staff decision; the stale-request close keeps it and
 * moves `updatedAt`, so both must be past the cutoff. PENDING, NEEDS_INFO and
 * SUPERSEDED requests never match.
 */
export function decidedDocumentWhere(
  now: Date,
): Prisma.ProfileVerificationDocumentWhereInput {
  const cutoff = daysBefore(now, DECIDED_DOCUMENT_RETENTION_DAYS);
  return {
    verification: {
      is: {
        status: { in: ["APPROVED", "REJECTED"] },
        reviewedAt: { lt: cutoff },
        updatedAt: { lt: cutoff },
      },
    },
  };
}

/**
 * Deletes the documents matching `where`: the row first, guarded by the same
 * `where`, so a submit or carry-over that links it meanwhile keeps row and
 * object; then the object. Every commit publishes its own key, so no other row names it.
 */
async function deleteDocumentsWhere(
  arm: "unlinked" | "decided",
  where: Prisma.ProfileVerificationDocumentWhereInput,
  errors: string[],
  failures: RunFailureReporter,
  outOfTime: () => boolean,
): Promise<{ deleted: number; objectsNotDeleted: number }> {
  let deleted = 0;
  let objectsNotDeleted = 0;
  let after: string | undefined;
  for (let page = 0; page < DOCUMENT_PAGES; page += 1) {
    if (outOfTime()) break;
    const rows = await prisma.profileVerificationDocument.findMany({
      where: after ? { AND: [where, { id: { gt: after } }] } : where,
      orderBy: { id: "asc" },
      select: { id: true, storagePath: true },
      take: DOCUMENT_PAGE,
    });
    for (const row of rows) {
      // An unstarted row keeps its row and object for the next run.
      if (outOfTime()) return { deleted, objectsNotDeleted };
      try {
        const gone = await prisma.profileVerificationDocument.deleteMany({
          where: { AND: [where, { id: row.id }] },
        });
        if (gone.count !== 1) continue;
        deleted += 1;
        if (!(await deleteAsset(DOCUMENT_BUCKET, row.storagePath))) {
          objectsNotDeleted += 1;
          throw new Error("Storage did not confirm the object is gone");
        }
      } catch (error) {
        errors.push(`${arm} ${row.id}: ${String(error)}`);
        failures.add("sweepVerification.deleteDocuments", error, {
          documentId: row.id,
          arm,
        });
      }
    }
    if (rows.length < DOCUMENT_PAGE) break;
    after = rows[rows.length - 1]?.id;
  }
  return { deleted, objectsNotDeleted };
}

async function remindUnanswered(now: Date, errors: string[]): Promise<number> {
  const rows = await prisma.consultantProfileVerification.findMany({
    where: {
      status: "NEEDS_INFO",
      reminderSentAt: null,
      reviewedAt: {
        lt: daysBefore(now, NEEDS_INFO_REMINDER_DAYS),
        gte: daysBefore(now, NEEDS_INFO_CLOSE_DAYS),
      },
    },
    select: {
      id: true,
      rejectionReason: true,
      feedbackDetails: true,
      consultantProfile: { select: { id: true, userId: true } },
    },
    take: BATCH,
  });
  let sent = 0;
  for (const row of rows) {
    try {
      // The stamp (CAS on the null, still NEEDS_INFO, still in the window)
      // and the outbox row commit together: a stamp without a row would
      // silence the reminder for good.
      const staged = await prisma.$transaction(async (tx) => {
        const stamped = await tx.consultantProfileVerification.updateMany({
          where: {
            id: row.id,
            status: "NEEDS_INFO",
            reminderSentAt: null,
            reviewedAt: { lt: daysBefore(now, NEEDS_INFO_REMINDER_DAYS) },
          },
          data: { reminderSentAt: now },
        });
        if (stamped.count === 0) return null;
        const dashboardUrl = `/dashboard/consultant/${row.consultantProfile.id}/settings`;
        const reason = row.rejectionReason || row.feedbackDetails || undefined;
        const bell = await notifyVerificationStatusChanged(
          row.consultantProfile.userId,
          {
            status: "NEEDS_INFO",
            reason,
            dashboardUrl,
          },
          `verification-remind:${row.id}`,
          { tx },
        );
        const email = await stageVerificationDecidedEmail(
          {
            userId: row.consultantProfile.userId,
            verificationId: row.id,
            status: "NEEDS_INFO_REMINDER",
            reason,
            dashboardUrl,
            daysLeft: NEEDS_INFO_CLOSE_DAYS - NEEDS_INFO_REMINDER_DAYS,
          },
          tx,
        );
        return { bell, email };
      });
      if (!staged) continue;
      if (staged.bell.success && staged.bell.staged) {
        await attemptTrigger(staged.bell.staged);
      }
      await attemptOnboardingEmail(staged.email);
      sent += 1;
    } catch (error) {
      errors.push(`remind ${row.id}: ${String(error)}`);
    }
  }
  return sent;
}

async function closeStale(now: Date, errors: string[]): Promise<number> {
  const rows = await prisma.consultantProfileVerification.findMany({
    where: {
      status: "NEEDS_INFO",
      reviewedAt: { lt: daysBefore(now, NEEDS_INFO_CLOSE_DAYS) },
    },
    select: {
      id: true,
      consultantProfile: { select: { id: true, userId: true } },
    },
    take: BATCH,
  });
  let closed = 0;
  for (const row of rows) {
    try {
      const payload = {
        status: "REJECTED" as const,
        reason: NO_RESPONSE_REASON,
        dashboardUrl: `/dashboard/consultant/${row.consultantProfile.id}/settings`,
      };
      // The close and its notices commit together (revised D1): bell +
      // email rows are staged inside the row's transaction; attempts follow.
      const done = await prisma.$transaction(async (tx) => {
        const flipped = await tx.consultantProfileVerification.updateMany({
          where: { id: row.id, status: "NEEDS_INFO" },
          data: {
            status: "REJECTED",
            rejectionReason: NO_RESPONSE_REASON,
            // reviewedAt keeps the staff decision time; the close is the sweep's.
          },
        });
        if (flipped.count === 0) return null;
        await tx.consultantProfile.update({
          where: { id: row.consultantProfile.id },
          data: { verificationStatus: "REJECTED", isVerified: false },
        });
        const bell = await notifyVerificationStatusChanged(
          row.consultantProfile.userId,
          payload,
          { tx },
        );
        const email = await stageVerificationDecidedEmail(
          {
            userId: row.consultantProfile.userId,
            verificationId: row.id,
            status: "REJECTED",
            reason: NO_RESPONSE_REASON,
            dashboardUrl: payload.dashboardUrl,
          },
          tx,
        );
        return { bell, email };
      });
      if (!done) continue;
      // No public-surface purge: a NEEDS_INFO consultant was never listed.
      if (done.bell.success && done.bell.staged) {
        await attemptTrigger(done.bell.staged);
      }
      await attemptOnboardingEmail(done.email);
      closed += 1;
    } catch (error) {
      errors.push(`close ${row.id}: ${String(error)}`);
    }
  }
  return closed;
}

export async function sweepVerification(
  now: Date = new Date(),
): Promise<SweepVerificationResult> {
  return withCronLock("sweep-verification", { failMode: "open" }, async () => {
    const errors: string[] = [];
    const documentsOutOfTime = startDeadlineShare(DOCUMENT_START_SHARE);
    // One reporter for both document arms: at most one Sentry event a run, sent even when an arm throws.
    const failures = createRunFailureReporter("verification");
    let unlinked: Awaited<ReturnType<typeof deleteDocumentsWhere>>;
    let decided: Awaited<ReturnType<typeof deleteDocumentsWhere>>;
    try {
      unlinked = await deleteDocumentsWhere(
        "unlinked",
        unlinkedUploadWhere(now),
        errors,
        failures,
        documentsOutOfTime,
      );
      decided = await deleteDocumentsWhere(
        "decided",
        decidedDocumentWhere(now),
        errors,
        failures,
        documentsOutOfTime,
      );
    } finally {
      failures.flush();
    }
    const remindersSent = await remindUnanswered(now, errors);
    const staleClosed = await closeStale(now, errors);
    return {
      unlinkedDeleted: unlinked.deleted,
      decidedDeleted: decided.deleted,
      objectsNotDeleted: unlinked.objectsNotDeleted + decided.objectsNotDeleted,
      remindersSent,
      staleClosed,
      errors,
      success: errors.length === 0,
    };
  });
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
}
