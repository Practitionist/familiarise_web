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
