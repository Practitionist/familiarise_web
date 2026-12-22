import * as Sentry from "@sentry/nextjs";
import { scheduleAfter } from "@/lib/api/after-safe";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import { attemptTrigger, type StagedTrigger } from "./outbox";

export type StagedEmailBundleEntry =
  | {
      rows: StagedRecipientEmail[];
      emailType: string;
      budgetMs?: number;
    }
  | {
      list: StagedRecipientEmail[];
      emailType: string;
      budgetMs?: number;
    };

export interface StagedNotificationBundle {
  bells?: Array<StagedTrigger | null | undefined>;
  emails?: StagedEmailBundleEntry[];
}

function entryRows(entry: StagedEmailBundleEntry): StagedRecipientEmail[] {
  return "rows" in entry ? entry.rows : entry.list;
}

/**
 * Dispatches staged Novu bells and staged recipient emails after the response
 * settles, isolating individual delivery failures so none blocks the batch.
 */
export function flushNotificationsAfter(
  bundle: StagedNotificationBundle,
  op = "flushNotificationsAfter",
): Promise<void> {
  // A re-staged row comes back with the same id; attempt it once.
  const bells = [
    ...new Map(
      (bundle.bells ?? [])
        .filter((row): row is StagedTrigger => Boolean(row))
        .map((row) => [row.id, row]),
    ).values(),
  ];
  const emails = (bundle.emails ?? []).filter(
    (entry) => entryRows(entry).length > 0,
  );
  if (bells.length === 0 && emails.length === 0) {
    return Promise.resolve();
  }
  return scheduleAfter(async () => {
    const errors: unknown[] = [];
    await Promise.all([
      ...bells.map((row) =>
        attemptTrigger(row).catch((err: unknown) => {
          console.error(`Failed to deliver ${op}`, err);
          errors.push(err);
        }),
      ),
      // Loaded on send so the email stack stays out of every route's auth graph.
      ...emails.map((entry) =>
        import("@/lib/email/send-to-recipients")
          .then(({ attemptStaged }) =>
            attemptStaged(
              entryRows(entry),
              entry.emailType,
              entry.budgetMs ?? EMAIL_BUDGET_MS.LIFECYCLE,
            ),
          )
          .catch((err: unknown) => {
            console.error(`Failed to deliver email ${entry.emailType}`, err);
            errors.push(err);
          }),
      ),
    ]);
    if (errors.length > 0) {
      const first = errors[0];
      Sentry.captureException(
        first instanceof Error ? first : new Error(String(first)),
        {
          tags: { subsystem: "novu", op },
          extra: {
            errorCount: errors.length,
            bellCount: bells.length,
            emailBatchCount: emails.length,
          },
        },
      );
    }
  }, op);
}
