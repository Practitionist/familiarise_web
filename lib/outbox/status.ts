import type { OutboxStatus } from "@prisma/client";

/** A drainer may still attempt the row: staged, scheduled for a retry, or claimed. */
export const OUTBOX_DRAINABLE = [
  "PENDING",
  "RETRY",
  "IN_FLIGHT",
] as const satisfies readonly OutboxStatus[];

/** The vendor or receiver accepted it. */
export const OUTBOX_DELIVERED = [
  "SENT",
] as const satisfies readonly OutboxStatus[];

/** Stopped for good until an operator replays it: rejected, or retries ran out. */
export const OUTBOX_PARKED = [
  "FAILED",
  "DEAD_LETTER",
] as const satisfies readonly OutboxStatus[];

/** Not yet delivered, so the work is still owed: drainable or parked. */
export const OUTBOX_OWED = [
  ...OUTBOX_DRAINABLE,
  ...OUTBOX_PARKED,
] as const satisfies readonly OutboxStatus[];
