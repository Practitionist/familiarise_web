/** What one run of the review reminder job answers; free of Prisma so the job registry can import it. */
export interface RemindProductReviewsResult {
  scanned: number;
  reminded: number;
  failed: number;
  /** Purchases that passed the 30-day bound never reminded, stamped as skipped by this run. */
  expired: number;
  /** The expiry pass filled its cap, so older expired purchases may wait for the next run. */
  expiredHasMore: boolean;
  /** Due purchases remain for the next run. */
  hasMore: boolean;
}

/** A run an operator should see: a reminder was lost, or more expired purchases wait than one run stamps. */
export function reminderRunNeedsAttention(
  result: RemindProductReviewsResult,
): boolean {
  return result.expired > 0 || result.expiredHasMore;
}
