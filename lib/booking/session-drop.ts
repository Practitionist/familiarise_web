/**
 * The expert drops one upcoming plan session back to the plan ("I can't make
 * this session"). It is released as a learner's return is, `planEndsAt` moves
 * 7 days in the conditional write that counts the drop, and a drop inside 24
 * hours, or past the plan's free ones, records a strike. No money moves.
 */
import { AppointmentStatus, Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { withAppointmentLock } from "@/utils/appointmentlock";
import { isNamedExpertOfPlan } from "@/lib/enterprise/membership-guards";
import { BookingRuleError } from "./booking-rule-error";
import { recordExpertStrike } from "./expert-reliability";
import type { ExpertStrikeCause } from "./expert-reliability-rules";
import { mentorshipPlanEnd } from "./entitlement";
import { droppedNoticeCopy, renewalLine } from "./plan-session-notice-copy";
import { followPlanEnd } from "./renewal-window";
import {
  flushPlanSessionNotices,
  stagePlanSessionNotices,
} from "./plan-session-notices";
import {
  DROP_BLOCK_COPY,
  DROP_HISTORY_REASON,
  DROP_STRIKE_COPY,
  dropStrike,
  type DropStrike,
} from "./session-drop-rules";
import {
  assertLivePlanSession,
  assertPlanSettled,
  dbNow,
  extendedPlanEnd,
  PlanSessionForbiddenError,
  readPlanSession,
  releaseToPlan,
} from "./session-return";

export class SessionDropForbiddenError extends PlanSessionForbiddenError {
  constructor() {
    super("Only the plan's expert can drop its sessions.");
    this.name = "SessionDropForbiddenError";
  }
}

const NOT_DROPPABLE =
  "This session can no longer be dropped — it was moved, cancelled or already dropped.";

const strikeUnconfirmed = (strike: DropStrike) =>
  new BookingRuleError(
    "SESSION_DROP_STRIKE_UNCONFIRMED",
    DROP_STRIKE_COPY[strike],
  );

const STRIKE_CAUSE = {
  LATE: "EXPERT_SHORT_NOTICE_DROP",
  PAST_FREE: "EXPERT_REPEAT_DROP",
} as const satisfies Record<DropStrike, ExpertStrikeCause>;

interface SessionDropResult {
  occurrenceId: string;
  sessionsDropped: number;
  planEndsAt: string;
  strike: boolean;
}

export async function dropSessionToPlan(args: {
  appointmentId: string;
  occurrenceId: string;
  actorUserId: string;
  expertProfileId: string | null;
  /** The confirm the expert saw named the strike. */
  acceptsStrike: boolean;
}): Promise<SessionDropResult> {
  const committed = await withAppointmentLock(args.appointmentId, () =>
    withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const occ = await readPlanSession(
            tx,
            args.appointmentId,
            args.occurrenceId,
          );
          const sub = occ.appointment.mentorship;
          const plan = sub.mentorshipPlan;
          // On an organisation's plan, only while its active expert.
          if (!(await isNamedExpertOfPlan(tx, plan, args.expertProfileId))) {
            throw new SessionDropForbiddenError();
          }
          assertLivePlanSession(occ, {
            plan: new BookingRuleError(
              "SESSION_NOT_DROPPABLE",
              "Only a session of an active plan can be dropped.",
            ),
            session: new BookingRuleError(
              "SESSION_NOT_DROPPABLE",
              NOT_DROPPABLE,
            ),
          });
          const now = await dbNow(tx);
          if (occ.startsAt <= now) {
            throw new BookingRuleError(
              "SESSION_DROP_STARTED",
              DROP_BLOCK_COPY.STARTED,
            );
          }
          await assertPlanSettled(
            tx,
            args.appointmentId,
            new BookingRuleError(
              "SESSION_DROP_RESCHEDULE_OPEN",
              DROP_BLOCK_COPY.RESCHEDULE_OPEN,
            ),
            "This plan has an open payment dispute, so its sessions can't be dropped until it resolves.",
          );
          const strikeAt = (at: Date) =>
            dropStrike({
              startsAt: occ.startsAt,
              now: at,
              sessionsDropped: sub.sessionsDroppedByExpert,
            });
          const expected = strikeAt(now);
          if (expected && !args.acceptsStrike) {
            throw strikeUnconfirmed(expected);
          }

          const released = await releaseToPlan(tx, occ, {
            now,
            leadMs: 0,
            strictlyAfter: true,
            reason: DROP_HISTORY_REASON,
            actorUserId: args.actorUserId,
          });
          if (released.kind === "late") {
            throw new BookingRuleError(
              "SESSION_DROP_STARTED",
              DROP_BLOCK_COPY.STARTED,
            );
          }
          if (released.kind === "moved") {
            throw new BookingRuleError("SESSION_NOT_DROPPABLE", NOT_DROPPABLE);
          }
          // The reading that cleared the start also decides the strike; one the expert did not accept rolls back.
          const strike = strikeAt(released.at);
          if (strike && !args.acceptsStrike) throw strikeUnconfirmed(strike);
          // The counter and the extension move together, pinned to the count the strike was decided on.
          const endsAt = extendedPlanEnd(sub);
          const spent = await tx.mentorship.updateMany({
            where: {
              id: sub.id,
              status: AppointmentStatus.APPROVED,
              sessionsDroppedByExpert: sub.sessionsDroppedByExpert,
            },
            data: {
              sessionsDroppedByExpert: { increment: 1 },
              planEndsAt: endsAt,
            },
          });
          if (spent.count === 0) {
            throw new BookingRuleError("SESSION_NOT_DROPPABLE", NOT_DROPPABLE);
          }
          const renewal = await followPlanEnd(tx, {
            mentorshipId: sub.id,
            from: mentorshipPlanEnd(sub),
            to: endsAt,
          });
          if (strike) {
            await recordExpertStrike(tx, {
              expertProfileId: plan.expertProfileId,
              cause: STRIKE_CAUSE[strike],
              appointmentId: args.appointmentId,
              occurrenceIds: [occ.id],
              organizationId: occ.appointment.organizationId,
            });
          }

          const learner = sub.requestedBy?.user;
          const expert = plan.expertProfile?.user;
          const notices = await stagePlanSessionNotices(tx, {
            appointmentId: args.appointmentId,
            organizationId: occ.appointment.organizationId,
            key: `session-drop:${occ.id}`,
            emailType: "PLAN_SESSION_DROPPED",
            parties: [
              ...(learner
                ? [
                    {
                      userId: learner.id,
                      side: "learner" as const,
                      required: "CANCELLED_BY_HOST" as const,
                    },
                  ]
                : []),
              ...(expert ? [{ userId: expert.id, side: "host" as const }] : []),
            ],
            copyFor: (side, when) =>
              droppedNoticeCopy({
                side,
                planTitle: plan.title,
                sessionWhen: when(occ.startsAt),
                expertName: expert?.name ?? "Your expert",
                strike,
                renewalLine: renewalLine(side, renewal, when),
              }),
          });
          return {
            result: {
              occurrenceId: occ.id,
              sessionsDropped: sub.sessionsDroppedByExpert + 1,
              planEndsAt: endsAt.toISOString(),
              strike: strike !== null,
            },
            notices,
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    ),
  );
  await flushPlanSessionNotices(committed.notices, "session-drop");
  return committed.result;
}
