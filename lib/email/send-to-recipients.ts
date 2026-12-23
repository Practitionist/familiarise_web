/**
 * #1653 — fan a lifecycle email out to the recipients `loadEmailRecipients()`
 * resolved: render per recipient, honour the gate, attach the one-click
 * headers, and hand each message to the send core. Sequential on purpose:
 * PG_POOL_MAX=1 on Netlify serialises the outbox writes anyway.
 */

import * as Sentry from "@sentry/nextjs";
import type { ReactElement } from "react";
import prisma, { type Tx } from "@/lib/prisma";
import { isStopClass } from "./classify";
import {
  attempt,
  deliverUnreported,
  recordFailedEmail,
  screenForStaging,
  stageRenderFailure,
  stageScreened,
  type RenderedEmail,
  type ScreenedEmail,
  type StagedEmail,
  type UnrenderedEmail,
} from "./deliver";
import type { EmailRecipient } from "./preferences";
import { renderEmail } from "./render";
import { EmailSendingStoppedError } from "./sending-stop";
import {
  createRunReport,
  type RunReport,
  type SendFailure,
} from "./send-report";
import { listUnsubscribeHeaders } from "./unsubscribe";

export interface SendToRecipientsArgs {
  recipients: EmailRecipient[];
  emailType: string;
  from: string;
  subject: (recipient: EmailRecipient) => string;
  render: (recipient: EmailRecipient) => ReactElement;
  entityRef: string;
  budgetMs: number;
  replyTo?: string;
  deferAttempt?: boolean;
  /** A required notice: a render failure writes a `review:render_failed` row, not a Sentry event. */
  traceFailures?: boolean;
}

export interface SendToRecipientsResult {
  sent: number;
  skipped: number;
  failed: number;
  stagedEmails?: StagedRecipientEmail[];
}

/** A staged row and the message it holds, for `attemptStaged()` after commit. */
export interface StagedRecipientEmail {
  staged: StagedEmail | null;
  message: RenderedEmail;
}

/** Pre-rendered messages ready to stage inside a short database transaction. */
export interface PreparedRecipientEmails {
  emailType: string;
  entityRef: string;
  messages: RenderedEmail[];
  skipped: number;
  failed: number;
  /** Recipients whose render failed, kept only when the caller traces failures. */
  unrendered?: UnrenderedEmail[];
}

type Outcome =
  | { kind: "skipped" }
  | { kind: "failed"; error: unknown }
  | { kind: "message"; message: RenderedEmail };

type PrepareArgs = Omit<SendToRecipientsArgs, "budgetMs">;

async function prepare(
  recipient: EmailRecipient,
  args: PrepareArgs,
): Promise<Outcome> {
  if (!recipient.allowed) {
    return { kind: "skipped" };
  }
  try {
    const { html, text } = await renderEmail(args.render(recipient));
    return {
      kind: "message",
      message: {
        from: args.from,
        to: recipient.email,
        subject: args.subject(recipient),
        html,
        text,
        replyTo: args.replyTo,
        deliveryPolicy: {
          userId: recipient.userId,
          category: recipient.category,
        },
        headers: recipient.unsubscribeUrl
          ? listUnsubscribeHeaders(recipient.unsubscribeUrl)
          : undefined,
      },
    };
  } catch (renderError) {
    console.error(`[email] ${args.emailType} render failed:`, renderError);
    return { kind: "failed", error: renderError };
  }
}

/** One Sentry event for every render failure of a call, never one per recipient. */
function reportRenderFailures(
  emailType: string,
  failed: number,
  first: unknown,
): void {
  if (failed === 0) return;
  Sentry.captureException(
    first instanceof Error ? first : new Error(String(first)),
    { tags: { subsystem: "email", emailType }, extra: { failed } },
  );
}

export interface PrepareOptions {
  /** False for a sweep, which reports its failures once per run. */
  reportToSentry?: boolean;
  /** Keep each failed recipient so staging leaves a `review:render_failed` row. */
  traceFailures?: boolean;
}

/**
 * Pre-renders HTML, plain text, and unsubscribe headers in memory outside any DB transaction.
 * A caller that reports `failed` once per run passes `reportToSentry: false`.
 */
export async function prepareRecipientEmails(
  args: PrepareArgs,
  { reportToSentry = true, traceFailures = false }: PrepareOptions = {},
): Promise<PreparedRecipientEmails> {
  const messages: RenderedEmail[] = [];
  const unrendered: UnrenderedEmail[] = [];
  let skipped = 0;
  let failed = 0;
  let firstError: unknown = null;
  for (const recipient of args.recipients) {
    const outcome = await prepare(recipient, args);
    if (outcome.kind === "skipped") {
      skipped += 1;
    } else if (outcome.kind === "failed") {
      failed += 1;
      firstError ??= outcome.error;
      if (traceFailures) {
        unrendered.push({
          from: args.from,
          to: recipient.email,
          deliveryPolicy: {
            userId: recipient.userId,
            category: recipient.category,
          },
        });
      }
    } else {
      messages.push(outcome.message);
    }
  }
  if (skipped > 0) {
    console.info(
      `[email] skipped ${args.emailType} for ${skipped} recipient(s): preference`,
    );
  }
  if (reportToSentry) reportRenderFailures(args.emailType, failed, firstError);
  return {
    emailType: args.emailType,
    entityRef: args.entityRef,
    messages,
    skipped,
    failed,
    ...(traceFailures ? { unrendered } : {}),
  };
}

/**
 * Persists pre-rendered messages, and a trace row per traced render failure, to `EmailOutbox`
 * inside `tx`: one suppression read and one insert, however many recipients.
 */
export async function stagePreparedEmails(
  tx: Pick<Tx, "emailOutbox" | "emailSuppression">,
  prepared: PreparedRecipientEmails,
): Promise<StagedRecipientEmail[]> {
  return stageScreenedEmails(
    tx,
    {
      prepared,
      screened: await screenForStaging(
        prepared.messages,
        prepared.emailType,
        tx,
      ),
    },
    prepared.entityRef,
  );
}

/** Prepared messages with their hold and suppression verdicts, read before a transaction. */
export interface ScreenedRecipientEmails {
  prepared: PreparedRecipientEmails;
  screened: ScreenedEmail[];
}

/** The reads {@link stagePreparedEmails} makes inside its transaction, made before it in one query. */
export async function screenPreparedEmails(
  prepared: PreparedRecipientEmails,
): Promise<ScreenedRecipientEmails> {
  return {
    prepared,
    screened: await screenForStaging(prepared.messages, prepared.emailType),
  };
}

/** Stages screened messages in one insert, and a trace row per traced render failure, inside `tx`. */
export async function stageScreenedEmails(
  tx: Pick<Tx, "emailOutbox">,
  { prepared, screened }: ScreenedRecipientEmails,
  entityRef: string,
): Promise<StagedRecipientEmail[]> {
  const staged = await stageScreened(
    tx,
    screened,
    prepared.emailType,
    entityRef,
  );
  for (const unrendered of prepared.unrendered ?? []) {
    await stageRenderFailure(tx, unrendered, prepared.emailType, entityRef);
  }
  return screened.map(({ message }, i) => ({ staged: staged[i], message }));
}

async function traceSendRenderFailure(
  recipient: EmailRecipient,
  args: SendToRecipientsArgs,
): Promise<void> {
  try {
    await stageRenderFailure(
      prisma,
      {
        from: args.from,
        to: recipient.email,
        deliveryPolicy: {
          userId: recipient.userId,
          category: recipient.category,
        },
      },
      args.emailType,
      args.entityRef,
    );
  } catch (error) {
    console.error(`[email] ${args.emailType} render trace failed:`, error);
  }
}

/** Sends each recipient's message and reports the failures once for the whole call. */
export async function sendToRecipients(
  args: SendToRecipientsArgs,
): Promise<SendToRecipientsResult> {
  const result: SendToRecipientsResult = { sent: 0, skipped: 0, failed: 0 };
  const stagedEmails: StagedRecipientEmail[] = [];
  const failures: SendFailure[] = [];
  const report = createRunReport();
  const renders = { failed: 0, first: null as unknown };
  for (const recipient of args.recipients) {
    const outcome = await prepare(recipient, args);
    if (outcome.kind === "failed") {
      renders.failed += 1;
      renders.first ??= outcome.error;
      if (args.traceFailures) await traceSendRenderFailure(recipient, args);
    }
    if (outcome.kind !== "message") {
      result[outcome.kind] += 1;
      continue;
    }
    const delivered = await deliverUnreported(outcome.message, args.emailType, {
      entityRef: args.entityRef,
      budgetMs: args.budgetMs,
      report,
      ...(args.deferAttempt ? { deferAttempt: true } : {}),
    });
    if (!delivered.success && delivered.failure) {
      failures.push(delivered.failure);
    }
    if (delivered.stageFailed) {
      failures.push({ kind: "stage_failed", message: delivered.stageFailed });
    }
    if (args.deferAttempt && (delivered.stagedRow ?? delivered.stagedEmail)) {
      stagedEmails.push({
        staged: delivered.stagedRow ?? delivered.stagedEmail ?? null,
        message: outcome.message,
      });
    }
    if (delivered.success || delivered.staged) result.sent += 1;
    else result.failed += 1;
  }
  if (result.skipped > 0) {
    console.info(
      `[email] skipped ${args.emailType} for ${result.skipped} recipient(s): preference`,
    );
  }
  // A traced render failure is a `review:render_failed` row instead of an event.
  if (!args.traceFailures) {
    reportRenderFailures(args.emailType, renders.failed, renders.first);
  }
  report.addFailures(args.emailType, failures);
  report.flush();
  return args.deferAttempt ? { ...result, stagedEmails } : result;
}

/** One staged message of a fan-out with its own email type. */
export interface StagedAttempt extends StagedRecipientEmail {
  emailType: string;
}

/** One staged message's attempt: its failure goes into `failures`, a quota line it crosses into `report`; the caller reports both once. */
export async function attemptOne(
  { staged, message, emailType }: StagedAttempt,
  budgetMs: number,
  failures: SendFailure[],
  report: RunReport,
): Promise<{ sent: boolean; stoppedBy: string | null }> {
  const result = await attempt(staged, message, emailType, {
    budgetMs,
    report,
  });
  if (result.success) return { sent: true, stoppedBy: null };
  let stoppedBy =
    result.error instanceof EmailSendingStoppedError
      ? result.error.message
      : null;
  if (result.failure) {
    failures.push(result.failure);
    if (isStopClass(result.failure.kind)) stoppedBy = result.failure.message;
  }
  return { sent: false, stoppedBy };
}

/**
 * Attempts each staged message in order and reports once for the call, or
 * into `report` when the caller reports once per run. Once sending is stopped
 * no further message is attempted: the stop already moved staged rows to its
 * deadline, and an unstaged message is recorded for the relay.
 */
export async function attemptEach(
  list: readonly StagedAttempt[],
  reportAs: string,
  budgetMs: number,
  report?: RunReport,
): Promise<void> {
  const failures: SendFailure[] = [];
  const own = report ?? createRunReport();
  let stoppedBy: string | null = null;
  let notAttempted = 0;
  for (const entry of list) {
    if (stoppedBy) {
      notAttempted += 1;
      if (!entry.staged) {
        await recordFailedEmail(entry.message, entry.emailType, stoppedBy);
      }
      continue;
    }
    ({ stoppedBy } = await attemptOne(entry, budgetMs, failures, own));
  }
  own.addFailures(reportAs, failures, notAttempted);
  if (!report) own.flush();
}

export async function attemptStaged(
  list: StagedRecipientEmail[],
  emailType: string,
  budgetMs: number,
  report?: RunReport,
): Promise<void> {
  await attemptEach(
    list.map((entry) => ({ ...entry, emailType })),
    emailType,
    budgetMs,
    report,
  );
}
