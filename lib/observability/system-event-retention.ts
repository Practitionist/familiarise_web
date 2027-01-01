import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { startDeadline } from "@/lib/cron/run-deadline";
import { PENDING_ROW_FAILURE_CATEGORY } from "@/lib/observability/standing-finding";
import {
  CLASS_END_REFUND_KEY_PREFIX,
  SEAT_SHARE_REFUND_KEY_PREFIX,
} from "@/lib/booking/class-series";
import { PLAN_CANCEL_QUOTE_PREFIX } from "@/lib/booking/plan-cancel-quote";
import { DISPUTE_FIGURE_MISMATCH_PREFIX } from "@/lib/payments/dispute-status";
import {
  CLASS_END_UNRECORDED_PREFIX,
  MISSED_SESSION_UNDECIDED_PREFIX,
  SEAT_SHARE_UNRECORDED_PREFIX,
  UNRECORDED_SHARE_CLOSED_PREFIX,
} from "@/lib/payments/operations/refund-purpose";
import {
  TOP_UP_NETTED_PREFIX,
  TOP_UP_SETTLED_PREFIX,
} from "@/lib/payments/operations/top-up-attribution";
import { MEMBER_REFUND_CLEARED_PREFIX } from "@/lib/payments/operations/cleared-member-cash";
import { OWED_ALREADY_HELD_PREFIX } from "@/lib/payments/operations/top-up-record";
import { SESSION_PAY_PREFIX } from "@/lib/payments/payouts/session-pay-keys";

const RETENTION_DAYS = 400;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const idRows = z.array(z.object({ id: z.string() }));

/**
 * Correlation prefixes whose readers look at events of any age: the latest
 * event is current state (wallet freeze, class reliability) or its existence is
 * a once-only guard or an open needs-human item. The newest event per
 * (correlationId, category) under these prefixes is never pruned.
 */
const STATE_BEARING_EVENT_PREFIXES = [
  "wallet-freeze:",
  "class-reliability:",
  "partial-credit:",
  "partial-credit-closed:",
  "held-paid-seat:",
  "session-refund-failed:",
  "orphaned-payment:",
  "orphan-escrow:",
  "double-booking:",
  "double-booking-blocked:",
  "capture-unseated-seat:",
  "unapplied-capture:",
  // Money the bank took twice, raised once and listed until a person says what became of it.
  DISPUTE_FIGURE_MISMATCH_PREFIX,
  // What a learner's plan cancel priced; an outage found later is paid against it (`lateOutageShortfall`).
  PLAN_CANCEL_QUOTE_PREFIX,
  // What an admin cleared to send a member who pays their seat whole; a refund a dispute holds may be sent years later.
  MEMBER_REFUND_CLEARED_PREFIX,
  // What a refund took of a session's pay the bank had; a corrected ruling gives it back (`readSessionPay`).
  SESSION_PAY_PREFIX,
  // One per plan session: its no-show's effects were applied (`applyPlanNoShowTx`).
  "plan-no-show:",
  // One per webinar or trial session: the expert's absence was applied (`applyEventHostMissTx`).
  "event-host-miss:",
] as const;

function likePattern(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A refund left to a person with no close and no live refund under its key (the keys of `unrecordedShareRowOf`): never pruned, being the only record of money owed. */
function openUnrecordedShare(): Prisma.Sql {
  const seatShare = SEAT_SHARE_UNRECORDED_PREFIX.length + 1;
  const classEnd = CLASS_END_UNRECORDED_PREFIX.length + 1;
  const missed = MISSED_SESSION_UNDECIDED_PREFIX.length + 1;
  return Prisma.sql`(
    (e."correlationId" LIKE ${likePattern(SEAT_SHARE_UNRECORDED_PREFIX)}
      OR e."correlationId" LIKE ${likePattern(CLASS_END_UNRECORDED_PREFIX)}
      OR e."correlationId" LIKE ${likePattern(MISSED_SESSION_UNDECIDED_PREFIX)})
    AND NOT EXISTS (
      SELECT 1 FROM "SystemEvent" c
      WHERE c."correlationId" = ${UNRECORDED_SHARE_CLOSED_PREFIX} || e."id"::text)
    AND NOT EXISTS (
      SELECT 1 FROM "Refund" r
      WHERE r."status" IN ('PENDING', 'SUCCEEDED')
        AND r."dedupeKey" = CASE
          WHEN e."correlationId" LIKE ${likePattern(SEAT_SHARE_UNRECORDED_PREFIX)}
            THEN ${SEAT_SHARE_REFUND_KEY_PREFIX} || e."id"::text || ':pay:'
              || substr(e."correlationId", ${seatShare}::int)
          WHEN e."correlationId" LIKE ${likePattern(MISSED_SESSION_UNDECIDED_PREFIX)}
            THEN 'expert-absent:' || substr(e."correlationId", ${missed}::int)
          ELSE ${CLASS_END_REFUND_KEY_PREFIX}
            || replace(substr(e."correlationId", ${classEnd}::int), ':pay:', ':hand:pay:')
        END))`;
}

/** What a held top-up's release reads while its hold is active, at any age: the event that recorded it and what settled or netted it. */
function holdsAnActiveTopUp(): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "EarningsHold" h
    WHERE h."releasedAt" IS NULL AND h."reason" = 'OPERATOR'
      AND h."sourceRef" LIKE ${likePattern(OWED_ALREADY_HELD_PREFIX)}
      AND (e."correlationId" = h."sourceRef"
        OR e."correlationId" = ${TOP_UP_SETTLED_PREFIX} || h."sourceRef"
        OR starts_with(e."correlationId", ${TOP_UP_NETTED_PREFIX} || h."sourceRef" || ':')))`;
}

/** Oldest-first ids past the cutoff, skipping each state-bearing key's newest event, every unanswered refund left to a person, what an active top-up hold is released by and every row-failure report Sentry has not accepted. */
function prunableIds(cutoff: Date, take: number): Prisma.Sql {
  const patterns = STATE_BEARING_EVENT_PREFIXES.map(likePattern);
  return Prisma.sql`
    SELECT e."id" FROM "SystemEvent" e
    WHERE e."createdAt" < ${cutoff}
      AND e."category" <> ${PENDING_ROW_FAILURE_CATEGORY}
      AND NOT (
        COALESCE(e."correlationId" LIKE ANY (${patterns}::text[]), false)
        AND NOT EXISTS (
          SELECT 1 FROM "SystemEvent" n
          WHERE n."correlationId" = e."correlationId"
            AND n."category" = e."category"
            AND (n."createdAt", n."id") > (e."createdAt", e."id")))
      AND NOT COALESCE(${openUnrecordedShare()}, false)
      AND NOT COALESCE(${holdsAnActiveTopUp()}, false)
    ORDER BY e."createdAt", e."id"
    LIMIT ${take}`;
}

/** Removes one oldest-first slice under the 400-day policy. */
export async function pruneSystemEvents(
  opts: { limit?: number; startedAt?: number } = {},
) {
  const limit = Math.min(MAX_LIMIT, Math.max(1, opts.limit ?? DEFAULT_LIMIT));
  const outOfTime = startDeadline(opts.startedAt);
  return withCronLock(
    "prune-system-events",
    { failMode: "closed" },
    async () => {
      if (outOfTime())
        return { success: true, examined: 0, pruned: 0, hasMore: true };
      const cutoff = new Date(
        Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000,
      );
      const rows = idRows.parse(
        await prisma.$queryRaw(prunableIds(cutoff, limit + 1)),
      );
      const candidates = rows.slice(0, limit);
      if (candidates.length > 0 && outOfTime())
        return {
          success: true,
          examined: candidates.length,
          pruned: 0,
          hasMore: true,
        };
      // The delete re-applies the selection, so a key's newest event survives a concurrent write.
      const pruned =
        candidates.length > 0
          ? await prisma.$executeRaw(Prisma.sql`
              DELETE FROM "SystemEvent" WHERE "id" IN (
                SELECT p."id" FROM (${prunableIds(cutoff, limit)}) p
                WHERE p."id" IN (${Prisma.join(candidates.map((row) => row.id))}))`)
          : 0;
      return {
        success: true,
        examined: candidates.length,
        pruned,
        hasMore: rows.length > limit,
      };
    },
  );
}
