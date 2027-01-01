import { z } from "zod";

const REASON_MESSAGE = "Give a reason of at least 5 characters.";

/** A reason an auditor can read later; five characters rules out "ok"/"fix". */
export const opsReasonSchema = z
  .string({
    error: REASON_MESSAGE,
  })
  .trim()
  .min(5, REASON_MESSAGE)
  .max(1000);

/** For doors about a person whose address must not stay in the staff log. */
export const opsReasonWithoutEmailSchema = opsReasonSchema.refine(
  (reason) => !/[@\uFE6B\uFF20]/.test(reason),
  "Write the reason without an email address or an @ sign.",
);

/** The audit row's reason when a door did not require one and none was sent. */
export const NO_REASON_GIVEN = "No reason given";
