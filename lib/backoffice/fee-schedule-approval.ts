import { z } from "zod";

/** The word an admin types to approve a fee schedule; the dialog shows it and the door requires it. */
export const FEE_SCHEDULE_APPROVE_WORD = "APPROVE";

/** The approve door's body beyond its reason. */
export const FEE_SCHEDULE_APPROVE_SHAPE = {
  confirm: z.literal(FEE_SCHEDULE_APPROVE_WORD),
};
