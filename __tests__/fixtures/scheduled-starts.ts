import type { ScheduledStart } from "../../lib/payments/operations/cancellation-policy";

/** Placed sessions nobody moved, so each one's notice is to its own start. */
export const unmoved = (...starts: number[]): ScheduledStart[] =>
  starts.map((startsAt) => ({ startsAt, noticeAt: startsAt }));
