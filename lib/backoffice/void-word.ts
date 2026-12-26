import type { OccurrenceOutcome } from "@prisma/client";

import { COMPLETION_FOR_OUTCOME } from "@/lib/booking/session-outcome";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

/** A class or webinar session voided for its host or the platform refunds every paid seat that gets no make-up; a 1:1 void acts for one learner. */
export const voidWord = (
  isGroupSession: boolean,
  outcome: OccurrenceOutcome,
) =>
  isGroupSession && COMPLETION_FOR_OUTCOME[outcome] === "VOIDED"
    ? TYPED_CONFIRM_WORDS.refund
    : undefined;

/** An outcome set or confirmed on a past session, or the host's cancel of a future class session. */
export type SessionDecision = OccurrenceOutcome | "CANCEL_SESSION";

/** Whether the decision can lead to a refund at all; a session held, forfeited or parked refunds nobody. */
export const canRefundSession = (decision: SessionDecision): boolean =>
  decision === "CANCEL_SESSION" ||
  COMPLETION_FOR_OUTCOME[decision] === "VOIDED";
