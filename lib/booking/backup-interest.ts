/**
 * Slot backup interest, "Notify me if this time opens": a learner's interest
 * in a 1:1 window someone else holds. Notify-only: nothing is reserved, so
 * when a held window is released every eligible learner is told at once and
 * the first to book gets it. Rows are staged by the release paths inside their
 * own transaction and drained by the outbox relays after the commit. The
 * lifecycle (cooldown, retention) is shared with the appointment waitlist.
 */

import { AppointmentsType, BackupInterestStatus, Prisma } from "@prisma/client";

import prisma, { type Tx, type PrismaLike } from "@/lib/prisma";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  stageWindowOpenedEmail,
  whenText,
  type StagedRecipientEmail,
} from "@/lib/email/senders/booking";
import { BookingRuleError } from "./booking-rule-error";
import {
  BACKUP_INTEREST_CAP,
  backupBookHref,
} from "./interest/backup-interest-list";
import {
  OPEN_INTEREST,
  notifiableInterest,
  purgeSettledBackupInterest,
  purgeableBackupInterestWhere,
  renoticeBucket,
} from "./interest/lifecycle";

export interface BackupWindow {
  expertProfileId: string;
  windowStart: Date;
  windowEnd: Date;
}

/** Rows whose window overlaps [start, end). */
const overlapping = (
  w: BackupWindow,
): Prisma.WindowBackupInterestWhereInput => ({
  expertProfileId: w.expertProfileId,
  windowStart: { lt: w.windowEnd },
  windowEnd: { gt: w.windowStart },
});

/** Register (idempotent on the window), capped at three open rows. */
export async function registerBackupInterest(args: {
  userId: string;
  expertProfileId: string;
  windowStart: Date;
  windowEnd: Date;
  planKind: AppointmentsType;
  planId?: string | null;
  now?: Date;
}) {
  const now = args.now ?? new Date();
  if (args.windowEnd <= now || args.windowEnd <= args.windowStart) {
    throw new BookingRuleError(
      "BACKUP_WINDOW_PAST",
      "That time has already passed.",
      400,
    );
  }
  return prisma.$transaction(
    async (tx) => {
      const key = {
        expertProfileId_userId_windowStart: {
          expertProfileId: args.expertProfileId,
          userId: args.userId,
          windowStart: args.windowStart,
        },
      };
      const existing = await tx.windowBackupInterest.findUnique({
        where: key,
        select: { id: true, status: true },
      });
      if (existing && OPEN_INTEREST.includes(existing.status)) return existing;
      const open = await tx.windowBackupInterest.count({
        where: { userId: args.userId, status: { in: OPEN_INTEREST } },
      });
      if (open >= BACKUP_INTEREST_CAP) {
        throw new BookingRuleError(
          "BACKUP_INTEREST_CAP",
          `You can wait on at most ${BACKUP_INTEREST_CAP} times at once — withdraw one to add another.`,
        );
      }
      return tx.windowBackupInterest.upsert({
        where: key,
        create: {
          expertProfileId: args.expertProfileId,
          userId: args.userId,
          windowStart: args.windowStart,
          windowEnd: args.windowEnd,
          planKind: args.planKind,
          planId: args.planId ?? null,
        },
        update: {
          status: BackupInterestStatus.WAITING,
          windowEnd: args.windowEnd,
          notifiedAt: null,
          bookedAt: null,
        },
        select: { id: true, status: true },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** F-2 — the learner withdraws; only their own open row moves. */
export function withdrawBackupInterest(userId: string, id: string) {
  return prisma.windowBackupInterest.updateMany({
    where: { id, userId, status: { in: OPEN_INTEREST } },
    data: { status: BackupInterestStatus.EXPIRED },
  });
}

/** F-2 — the learner's own open rows, soonest window first. */
export function listBackupInterest(userId: string) {
  return prisma.windowBackupInterest.findMany({
    where: {
      userId,
      status: { in: OPEN_INTEREST },
      windowEnd: { gt: new Date() },
    },
    orderBy: { windowStart: "asc" },
    select: {
      id: true,
      expertProfileId: true,
      windowStart: true,
      windowEnd: true,
      planKind: true,
      planId: true,
      status: true,
      expertProfile: { select: { user: { select: { name: true } } } },
    },
  });
}

export interface StagedBackupInterestNotices {
  bells: StagedTrigger[];
  emails: StagedRecipientEmail[];
}

export async function flushBackupInterestNotices(
  bundle?: StagedBackupInterestNotices | null,
): Promise<void> {
  const bells = bundle?.bells ?? [];
  const emails = bundle?.emails ?? [];
  if (bells.length === 0 && emails.length === 0) return;
  await flushNotificationsAfter(
    {
      bells,
      emails:
        emails.length > 0 ? [{ rows: emails, emailType: "WINDOW_OPENED" }] : [],
    },
    "backup-interest.window-opened",
  );
}

/**
 * A held window was released: every eligible row overlapping it whose window
 * has not started flips to NOTIFIED, and a bell and an email are staged per
 * row. The claim repeats the status and cooldown test in its WHERE and the
 * bell is keyed on the row and cooldown bucket, so a row hears at most once
 * per 12 hours. Run it inside the releasing transaction; flush after commit.
 */
export async function stageBackupInterestNotices(
  tx: Tx,
  window: BackupWindow,
  now = new Date(),
): Promise<StagedBackupInterestNotices> {
  const notifiable = notifiableInterest(now);
  const bucket = renoticeBucket(now);
  const rows = await tx.windowBackupInterest.findMany({
    where: {
      ...overlapping(window),
      ...notifiable,
      AND: [{ windowStart: { gt: now } }],
    },
    // One joined statement; under "query" the empty profile and user levels still run.
    relationLoadStrategy: "join",
    select: {
      id: true,
      userId: true,
      expertProfileId: true,
      planKind: true,
      planId: true,
      windowStart: true,
      windowEnd: true,
      expertProfile: { select: { user: { select: { name: true } } } },
    },
  });
  const bells: StagedTrigger[] = [];
  const emails: StagedRecipientEmail[] = [];
  for (const row of rows) {
    const claimed = await tx.windowBackupInterest.updateMany({
      where: { id: row.id, ...notifiable },
      data: { status: BackupInterestStatus.NOTIFIED, notifiedAt: now },
    });
    if (claimed.count === 0) continue;
    const expertName = row.expertProfile.user.name ?? "your expert";
    const href = backupBookHref({
      ...row,
      windowStart: row.windowStart.toISOString(),
      windowEnd: row.windowEnd.toISOString(),
    });
    const viewer = await tx.user.findUnique({
      where: { id: row.userId },
      select: { timezone: true },
    });
    const bell = await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.WINDOW_OPENED,
      recipients: [row.userId],
      payload: {
        expertName,
        // In the learner's own zone, as the email renders it.
        windowText: whenText(
          row.windowStart,
          viewer?.timezone ?? "Asia/Kolkata",
        ),
        dashboardUrl: href,
      },
      dedupeKey: `window-opened:${row.id}:${bucket}`,
    });
    if (bell) bells.push(bell);
    emails.push(
      ...(await stageWindowOpenedEmail(tx, {
        interestId: row.id,
        userId: row.userId,
        expertName,
        windowStart: row.windowStart,
        bookUrl: href,
      })),
    );
  }
  return { bells, emails };
}

/** The booking user's own overlapping row is BOOKED; nobody else's. */
export function markBackupInterestBooked(
  tx: Pick<Tx, "windowBackupInterest">,
  userId: string,
  window: BackupWindow,
  now = new Date(),
) {
  return tx.windowBackupInterest.updateMany({
    where: { ...overlapping(window), userId, status: { in: OPEN_INTEREST } },
    data: { status: BackupInterestStatus.BOOKED, bookedAt: now },
  });
}

/** A confirmed 1:1 marks the booker's waits on each of its live host windows BOOKED. */
export async function markAppointmentWindowsBooked(
  tx: Pick<Tx, "appointmentOccurrence" | "windowBackupInterest">,
  appointmentId: string,
  userId: string,
) {
  const windows = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId,
      ...liveOccurrenceWhere,
      expertProfileId: { not: null },
    },
    select: { expertProfileId: true, startsAt: true, endsAt: true },
  });
  for (const w of windows) {
    if (!w.expertProfileId) continue;
    await markBackupInterestBooked(tx, userId, {
      expertProfileId: w.expertProfileId,
      windowStart: w.startsAt,
      windowEnd: w.endsAt,
    });
  }
}

// Shared by the expiry write and the stale-request sweep's idle probe.
function lapsedBackupInterestWhere(now: Date) {
  return {
    windowEnd: { lt: now },
    status: { in: OPEN_INTEREST },
  } satisfies Prisma.WindowBackupInterestWhereInput;
}

export async function hasLapsedBackupInterest(
  db: PrismaLike,
  now: Date,
): Promise<boolean> {
  const row = await db.windowBackupInterest.findFirst({
    where: {
      OR: [lapsedBackupInterestWhere(now), purgeableBackupInterestWhere(now)],
    },
    select: { id: true },
  });
  return row !== null;
}

/** The stale-request arm: open rows whose window has passed expire; settled rows past retention are deleted. */
export async function expireBackupInterest(
  now: Date,
  purgeLimit: number,
): Promise<{ expired: number; purged: number }> {
  const expired = await prisma.windowBackupInterest.updateMany({
    where: lapsedBackupInterestWhere(now),
    data: { status: BackupInterestStatus.EXPIRED },
  });
  const purged = await purgeSettledBackupInterest(prisma, now, purgeLimit);
  return { expired: expired.count, purged };
}

/**
 * F-3 — the one call a release path makes, inside its transaction and before
 * it frees the rows: every window this appointment still holds (tentative
 * holds only, unless a confirmed booking is being cancelled) tells its
 * waiting learners. A rollback takes the staged notices with it.
 */
export async function stageNoticesForAppointmentHolds(
  tx: Tx,
  appointmentId: string,
  opts: { includeConfirmed?: boolean } = {},
  now = new Date(),
): Promise<StagedBackupInterestNotices> {
  const held = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId,
      deletedAt: null,
      completionStatus: "SCHEDULED",
      endsAt: { gt: now },
      expertProfileId: { not: null },
      ...(opts.includeConfirmed ? {} : { isTentative: true }),
    },
    select: { expertProfileId: true, startsAt: true, endsAt: true },
  });
  return stageForWindows(
    tx,
    held.flatMap((row) =>
      row.expertProfileId
        ? [
            {
              expertProfileId: row.expertProfileId,
              windowStart: row.startsAt,
              windowEnd: row.endsAt,
            },
          ]
        : [],
    ),
    now,
  );
}

/** Stages each window's notices; one read first drops the windows of a series nobody waits on. */
async function stageForWindows(
  tx: Tx,
  windows: readonly BackupWindow[],
  now: Date,
): Promise<StagedBackupInterestNotices> {
  const waiting =
    windows.length > 1
      ? await tx.windowBackupInterest.findMany({
          where: {
            OR: windows.map(overlapping),
            status: { in: OPEN_INTEREST },
          },
          select: { expertProfileId: true, windowStart: true, windowEnd: true },
        })
      : null;
  const bells: StagedTrigger[] = [];
  const emails: StagedRecipientEmail[] = [];
  for (const window of windows) {
    const waited =
      !waiting ||
      waiting.some(
        (row) =>
          row.expertProfileId === window.expertProfileId &&
          row.windowStart < window.windowEnd &&
          row.windowEnd > window.windowStart,
      );
    if (!waited) continue;
    const staged = await stageBackupInterestNotices(tx, window, now);
    bells.push(...staged.bells);
    emails.push(...staged.emails);
  }
  return { bells, emails };
}

/**
 * A move freed these windows of a host (a reschedule replaced, a session went
 * back to the plan, a hold lapsed): tell the learners waiting on any window
 * the move did not take straight back. Staged in the releasing transaction;
 * the outbox relay delivers what the caller does not flush.
 */
export async function stageNoticesForFreedWindows(
  tx: Tx,
  expertProfileId: string,
  freed: readonly { startsAt: Date; endsAt: Date }[],
  retaken: readonly { startsAt: Date; endsAt: Date }[] = [],
  now = new Date(),
): Promise<StagedBackupInterestNotices> {
  const open = freed.filter(
    (window) =>
      window.endsAt > now &&
      !retaken.some(
        (row) => row.startsAt < window.endsAt && row.endsAt > window.startsAt,
      ),
  );
  return stageForWindows(
    tx,
    open.map((window) => ({
      expertProfileId,
      windowStart: window.startsAt,
      windowEnd: window.endsAt,
    })),
    now,
  );
}
