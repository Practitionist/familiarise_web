import type { PlatformFeedbackStatus } from "@prisma/client";

/** The three states the Feedback page shows over the five stored statuses. Display only. */
export const FEEDBACK_STATES = ["new", "seen", "done"] as const;
export type FeedbackState = (typeof FEEDBACK_STATES)[number];

export const FEEDBACK_STATE_STATUSES: Record<
  FeedbackState,
  readonly PlatformFeedbackStatus[]
> = {
  new: ["PENDING"],
  seen: ["ACKNOWLEDGED", "IN_PROGRESS"],
  done: ["RESOLVED", "CLOSED"],
};

export const FEEDBACK_STATE_LABEL: Record<FeedbackState, string> = {
  new: "New",
  seen: "Seen",
  done: "Done",
};

export function feedbackStateOf(status: PlatformFeedbackStatus): FeedbackState {
  return (
    FEEDBACK_STATES.find((state) =>
      FEEDBACK_STATE_STATUSES[state].includes(status),
    ) ?? "new"
  );
}
