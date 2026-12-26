import { z } from "zod";

import { assertGroupVoidConfirmed } from "@/lib/backoffice/group-void";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { holdSessionDecision } from "@/lib/backoffice/session-refund-limit";
import { confirmSessionOutcome } from "@/lib/backoffice/session-outcomes";
import { typedConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { NEGATIVE_MONEY_OUTCOMES } from "@/lib/booking/misses";

/**
 * Confirm one session's negative verdict as it stands; the body names the
 * outcome the operator saw, so a verdict changed since then is refused.
 * The refund it starts counts toward a staff member's refund limits.
 */
export const POST = withOpsAction(
  "classSeries.support",
  "session.confirm-outcome",
  { outcome: z.enum(NEGATIVE_MONEY_OUTCOMES), ...typedConfirmShape },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      const occurrenceId = params.occurrenceId;
      const { outcome } = body;
      const { reservedPaise, release } = await holdSessionDecision(tx, actor, {
        occurrenceId,
        decision: outcome,
      });
      const result = await confirmSessionOutcome(tx, {
        occurrenceId,
        outcome,
        actorUserId: actor.userId,
      }).catch(async (error: unknown) => {
        await release();
        throw error;
      });
      return {
        target: { kind: "AppointmentOccurrence", id: occurrenceId },
        correlationId: `session:${occurrenceId}`,
        before: result.before,
        after: {
          ...result.after,
          ...(reservedPaise === undefined ? {} : { reservedPaise }),
        },
        response: { result: result.after },
        afterCommit: async () => {
          await release();
          await result.afterCommit?.();
        },
      };
    },
  },
  {
    // Voiding a class or webinar session, or confirming its void, can refund every seat.
    precheck: ({ params, body }) =>
      assertGroupVoidConfirmed({
        occurrenceId: params.occurrenceId,
        outcome: body.outcome,
        confirm: body.confirm,
      }),
  },
);
