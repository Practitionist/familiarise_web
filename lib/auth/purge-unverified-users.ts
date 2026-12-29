import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  detachSessionAccessLogs,
  endSessions,
  stampSessionEnds,
} from "@/lib/auth/session-access-log";
import {
  UNFINISHED_ACCOUNT_TTL_DAYS,
  UNVERIFIED_ACCOUNT_TTL_DAYS,
} from "@/lib/auth/unfinished-account";
import { checkConsent, withdrawConsent } from "@/lib/compliance/dpdp";
import { scrubMailFootprintTx } from "@/lib/compliance/erasure/mail-footprint";
import { purgeProfileFiles } from "@/lib/compliance/erasure/profile-files";
import { derivePseudonym } from "@/lib/compliance/erasure/scrub-user";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { removeSubscriber } from "@/lib/novu/subscriber";
import { reportSentryMessage } from "@/lib/observability/report";

export const DEFAULT_PURGE_LIMIT = 200;
/** No new deletion starts after this; the rest waits for the next run. */
const START_BUDGET_MS = 16_000;

const daysBefore = (now: Date, days: number) =>
  new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

/**
 * A consumer that nothing hangs off: no profile, booking, payment, invoice,
 * referral or referral credit, membership, open waiting place, erasure request,
 * grievance, support ticket, report or product purchase. A referral code counts
 * once somebody used it, and an erasure request unless it was taken back.
 */
const NOTHING_ATTACHED: Prisma.UserWhereInput = {
  role: "USER",
  erasedAt: null,
  expertProfile: { is: null },
  learnerProfile: { is: null },
  staffProfile: { is: null },
  adminProfile: { is: null },
  orgWorkspaceProfile: { is: null },
  payments: { none: {} },
  consumerInvoices: { none: {} },
  appointmentParticipations: { none: {} },
  referralCredits: { none: {} },
  referral: { is: null },
  NOT: { referralCode: { is: { referrals: { some: {} } } } },
  orgMemberships: { none: {} },
  eventWaitlists: { none: { status: { in: ["WAITING", "NOTIFIED"] } } },
  windowBackupInterests: {
    none: { status: { in: ["WAITING", "NOTIFIED"] } },
  },
  erasureRequests: { none: { status: { not: "WITHDRAWN" } } },
  dpdpGrievances: { none: {} },
  supportCasesSubmitted: { none: {} },
  supportCasesRequested: { none: {} },
  reportsSubmitted: { none: {} },
  reportsReceived: { none: {} },
  digitalProductPurchases: { none: {} },
  digitalProductReports: { none: {} },
};

/**
 * A never-verified account created with a password more than 7 days ago, with no
 * other sign-in method. Re-applied in the delete itself, so a user who verifies
 * mid-run is never removed.
 */
export function unverifiedUserPurgeWhere(now: Date): Prisma.UserWhereInput {
  return {
    ...NOTHING_ATTACHED,
    emailVerified: false,
    createdAt: { lt: daysBefore(now, UNVERIFIED_ACCOUNT_TTL_DAYS) },
    accounts: { every: { providerId: "credential" } },
  };
}

/**
 * A verified account, whatever its sign-in method, that did not finish onboarding
 * within 30 days of creation. A date of birth refused as under 18 is never stored,
 * so those accounts are among them.
 */
export function unfinishedUserPurgeWhere(now: Date): Prisma.UserWhereInput {
  return {
    ...NOTHING_ATTACHED,
    emailVerified: true,
    onboardingCompleted: false,
    createdAt: { lt: daysBefore(now, UNFINISHED_ACCOUNT_TTL_DAYS) },
  };
}

/**
 * Deletes one verified, unfinished account and answers whether it did. The rows
 * that outlive it lose their link to the person: consent artifacts are withdrawn
 * and keep a pseudonymous subject, and the access log keeps its 180 days.
 */
async function deleteUnfinishedUser(id: string, now: Date): Promise<boolean> {
  const where = { ...unfinishedUserPurgeWhere(now), id };
  const ended = await prisma.$transaction(async (tx) => {
    // Every row that would spare the account references it, so its writer waits on this lock.
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id}::uuid FOR UPDATE`;
    const user = await tx.user.findFirst({ where, select: { email: true } });
    if (!user) return null;
    const invited = await tx.invitation.findFirst({
      where: {
        email: { equals: user.email, mode: "insensitive" },
        status: "PENDING",
        expiresAt: { gt: now },
      },
      select: { id: true },
    });
    if (invited) return null;

    // Account marketing consent carries the newsletter; without it, a subscription
    // confirmed through the public form is the person's own and stays.
    const tookMarketing = await checkConsent(
      { userId: id, purposeCode: "MARKETING_COMMS" },
      tx,
    );
    await scrubMailFootprintTx(tx, {
      userId: id,
      email: user.email,
      keepNewsletter: !tookMarketing,
    });
    await withdrawConsent({ userId: id, now }, tx);
    const unlinked = { userId: id, subjectPseudonymousId: null };
    if (await tx.consentArtifact.findFirst({ where: unlinked })) {
      await tx.consentArtifact.updateMany({
        where: unlinked,
        data: { subjectPseudonymousId: derivePseudonym(id) },
      });
    }
    const sessions = await endSessions(tx, { userId: id }, "REVOKED");
    const { count } = await tx.user.deleteMany({ where });
    // Rolls the consent and session writes back with it.
    if (count === 0) throw new Error("The account no longer qualifies");
    await detachSessionAccessLogs(tx, id);
    return sessions.ended;
  });
  if (!ended) return false;
  await stampSessionEnds([ended], { forgetUser: true });
  return true;
}

export interface PurgeUnverifiedUsersResult {
  success: boolean;
  scanned: number;
  purged: number;
  failed: number;
}

/**
 * The `purge-unverified-users` registry job: frees addresses squatted by a
 * sign-up nobody verified, and removes accounts whose owner never finished
 * onboarding. Failures are reported once per run.
 */
export async function purgeUnverifiedUsers(
  opts: { limit?: number; now?: Date } = {},
): Promise<PurgeUnverifiedUsersResult> {
  const startedAt = Date.now();
  return withCronLock(
    "purge-unverified-users",
    { failMode: "open" },
    async () => {
      const now = opts.now ?? new Date();
      const unverified = unverifiedUserPurgeWhere(now);
      const candidates = await prisma.user.findMany({
        where: { OR: [unverified, unfinishedUserPurgeWhere(now)] },
        select: { id: true, emailVerified: true },
        orderBy: { createdAt: "asc" },
        take: opts.limit ?? DEFAULT_PURGE_LIMIT,
      });

      let purged = 0;
      const failures: string[] = [];
      const subscriberFailures: string[] = [];
      const fileFailures: string[] = [];
      for (const { id, emailVerified } of candidates) {
        if (Date.now() - startedAt >= START_BUDGET_MS) break;
        let deleted = false;
        try {
          deleted = emailVerified
            ? await deleteUnfinishedUser(id, now)
            : (await prisma.user.deleteMany({ where: { ...unverified, id } }))
                .count > 0;
        } catch {
          failures.push(id);
        }
        if (!deleted) continue;
        purged += 1;
        // Best effort: users synced before verification gated Novu still have one.
        await removeSubscriber(id).catch(() => subscriberFailures.push(id));
        // Uploads need a session, so only a verified account can have left any.
        if (emailVerified && (await purgeProfileFiles(prisma, id)).length > 0) {
          fileFailures.push(id);
          // Storage is failing: the rest keep the rows that name their files.
          break;
        }
      }

      if (
        failures.length > 0 ||
        subscriberFailures.length > 0 ||
        fileFailures.length > 0
      ) {
        reportSentryMessage("UNVERIFIED_USER_PURGE_FAILURES", {
          subsystem: "auth",
          level: "warning",
          extra: {
            failed: failures.length,
            userIds: failures.slice(0, 20),
            subscriberDeleteFailed: subscriberFailures.length,
            subscriberUserIds: subscriberFailures.slice(0, 20),
            fileUserIds: fileFailures,
          },
        });
      }
      return {
        success: failures.length === 0,
        scanned: candidates.length,
        purged,
        failed: failures.length,
      };
    },
  );
}
