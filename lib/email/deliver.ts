import * as Sentry from "@sentry/nextjs";
import {
  Resend,
  type CreateEmailRequestOptions,
  type CreateEmailResponse,
  type Tag,
} from "resend";
import type { EmailSuppressionReason, Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { jobEnvironment } from "@/lib/cron/run-outcome";
import { EMAIL_BUDGET_MS, supportEmail } from "./config";
import {
  REDACTED_CREDENTIAL_BODY,
  carriesCredential,
  classifyResendError,
  isDefiniteRefusal,
  isStopClass,
  resendErrorText,
  terminalReason,
  type ResendErrorClass,
  type StopClass,
} from "./classify";
import {
  deliveryColumns,
  emailPolicyRefusal,
  EmailPolicyRefusedError,
  type EmailDeliveryPolicy,
} from "./delivery-policy";
import { idempotencyKeyFor } from "./idempotency";
import { IDEMPOTENCY_MISMATCH, RENDER_FAILED } from "./replay-policy";
import {
  createRunReport,
  type RunReport,
  type SendFailure,
  type SendFailureKind,
} from "./send-report";
import {
  EmailSendingStoppedError,
  confirmDispatch,
  passCredentialGate,
  passSendingGate,
  releaseTrial,
  retryAfterMs,
  stopDeadline,
  stoppedError,
  stopSending,
  type SendingGate,
  type SendingStop,
} from "./sending-stop";
import { mailTier, type MailTier, type TierHold } from "./mail-tier";
import {
  EmailReservedError,
  noteSendQuota,
  reservedError,
  reserveReleaseAt,
} from "./sending-quota";
import { UNSETTLED } from "@/lib/retry/provider-window";
import { EmailRecipientCappedError, overRecipientCap } from "./recipient-cap";
import {
  EmailSuppressedError,
  findSuppressed,
  findSuppression,
  normaliseEmail,
  type SuppressionReader,
} from "./suppression";
import {
  EmailHeldError,
  HELD_PRE_LAUNCH,
  heldRecipientDomain,
  logHeld,
  recipientsOf,
} from "./delivery-guard";
import { wireRequestOf, type WireRequest } from "./wire-request";

// The rendered message a sender hands over; its row keeps it, so a retry
// re-sends rather than re-renders.
export interface RenderedEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
  /** Sent with the message and stored on its row, so every resend carries them. */
  headers?: Record<string, string>;
  tags?: Tag[];
  /** Stored on the row and rechecked before every send; never sent to Resend. */
  deliveryPolicy?: EmailDeliveryPolicy;
}

export type DeliverResult =
  | {
      success: true;
      data?: CreateEmailResponse;
      staged: boolean;
      stagedRow?: StagedEmail;
      stagedEmail?: StagedEmail;
      /** The row could not be written (the message went send-first); the caller reports it once. */
      stageFailed?: string;
    }
  | {
      success: false;
      error: unknown;
      staged?: boolean;
      stagedRow?: StagedEmail;
      stagedEmail?: StagedEmail;
      /** Set when a send was tried and failed; a refusal before the send has none. */
      failure?: SendFailure;
      stageFailed?: string;
    };

export interface StagedEmail {
  id: string;
  idempotencyKey: string;
  suppressed?: EmailSuppressionReason;
  held?: true;
}

export interface StageOptions {
  /** Stage inside the caller's transaction so a rollback takes the row too. */
  tx?: Pick<Tx, "emailOutbox" | "emailSuppression">;
  /** `payment:<id>`, `user:<id>`, `newsletter:<email>`, `contact:<email>`. */
  entityRef?: string;
  /** The row id, when one row per source row is the dedupe (a campaign recipient's id). */
  id?: string;
  /** The caller reports a failed write once for its call or run, so this one does not. */
  quiet?: true;
}

export interface DeliverOptions {
  entityRef?: string;
  /** Inline send budget; defaults to the auth budget, the most generous one. */
  budgetMs?: number;
  /** Persist to outbox (`stage`) and return immediately so `attempt()` runs post-response. */
  deferAttempt?: boolean;
  /** The caller's one report, which a quota line this send crosses joins. */
  report?: Pick<RunReport, "add">;
}

// A send with no key fails loudly instead of returning silently; the row
// stays PENDING and replays once the key exists.
export class EmailNotConfiguredError extends Error {
  constructor(message = "RESEND_API_KEY is not configured") {
    super(message);
    this.name = "EmailNotConfiguredError";
  }
}

let resendClient: Resend | null = null;

// Lazy singleton so importing the module never touches the env at build time.
export function getResendClient(): Resend | null {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;

  if (!RESEND_API_KEY) {
    console.warn(
      "WARNING: RESEND_API_KEY is not defined. Email functionality will not work.",
    );
    return null;
  }

  if (!resendClient) {
    resendClient = new Resend(RESEND_API_KEY);
  }

  return resendClient;
}

const ENVIRONMENT_TAG = "environment";

/** Which deployment made the mail, in the letters, digits, `_` and `-` Resend takes in a tag. */
function environmentTag(): Tag {
  const value = jobEnvironment().replace(/[^A-Za-z0-9_-]/g, "-");
  return { name: ENVIRONMENT_TAG, value: value || "unknown" };
}

// Customers reply to a real mailbox unless the sender chose its own, and every message names its
// environment. Idempotent, so stage and attempt derive the same row and key from one message.
function asSent(message: RenderedEmail): RenderedEmail {
  const own = (message.tags ?? []).filter((t) => t.name !== ENVIRONMENT_TAG);
  return {
    ...message,
    replyTo: message.replyTo ?? supportEmail(),
    tags: [...own, environmentTag()],
  };
}

/** The headers and tags of the request a row sends; absent ones stay null. */
function storedRequestColumns(payload: RenderedEmail) {
  const { headers, tags } = wireRequestOf(payload);
  return { headers, tags };
}

/** The bodies the outbox row keeps; a live code or link never reaches the table. */
function storedBodies(
  message: RenderedEmail,
  emailType: string,
): { htmlBody: string; textBody: string | null } {
  if (carriesCredential(emailType)) {
    return { htmlBody: REDACTED_CREDENTIAL_BODY, textBody: null };
  }
  return { htmlBody: message.html, textBody: message.text ?? null };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The persistence point for a send that failed with no staged row: the
 * message lands in `EmailOutbox` (PENDING, retry-now) for the relay to send.
 * Best-effort, never throws, and never reports: its caller does.
 */
export async function recordFailedEmail(
  message: RenderedEmail,
  emailType: string,
  sendError: unknown,
  retryAt: Date = new Date(),
): Promise<void> {
  const payload = asSent(message);
  try {
    await prisma.emailOutbox.create({
      data: {
        recipient: payload.to,
        fromAddress: payload.from,
        replyTo: payload.replyTo ?? null,
        subject: payload.subject,
        ...storedBodies(payload, emailType),
        ...storedRequestColumns(payload),
        ...deliveryColumns(payload.deliveryPolicy),
        emailType,
        status: "PENDING",
        // Retry-now unless sending is stopped: backoff only starts once a replay itself fails.
        nextRetryAt: retryAt,
        lastError: errorText(sendError),
      },
    });
  } catch (persistError) {
    // The dead-letter insert itself failed — we've already lost the email;
    // taking down the caller too helps no one.
    console.error("[recordFailedEmail] persist failed:", persistError);
  }
}

/**
 * Phase one: write the rendered message as a PENDING `EmailOutbox`
 * row BEFORE any send, so the email exists the moment the business change
 * commits. Inside a caller's transaction a failure propagates (the row and
 * the business write roll back together); outside one it is reported and
 * `null` is returned, and `attempt()` falls back to send-first.
 */
export async function stage(
  message: RenderedEmail,
  emailType: string,
  opts: StageOptions = {},
): Promise<StagedEmail | null> {
  const payload = asSent(message);
  const db = opts.tx ?? prisma;
  const write = async (): Promise<StagedEmail> => {
    const heldDomain = heldRecipientDomain(recipientsOf(payload));
    const suppressed = heldDomain
      ? undefined
      : (await findSuppression(payload.to, db))?.reason;
    const verdict = stagingVerdict(emailType, heldDomain, suppressed);
    const row = await db.emailOutbox.create({
      data: {
        ...stagedRowData(payload, emailType, verdict, opts.entityRef),
        ...(opts.id ? { id: opts.id } : {}),
      },
      select: { id: true },
    });
    return stagedEmailOf(row.id, payload, emailType, verdict);
  };
  if (opts.tx) return write();
  try {
    return await write();
  } catch (persistError) {
    console.error(`[email] ${emailType} stage failed:`, persistError);
    if (opts.quiet) return null;
    Sentry.captureException(
      persistError instanceof Error
        ? persistError
        : new Error(String(persistError)),
      { tags: { subsystem: "email", emailType }, level: "warning" },
    );
    return null;
  }
}

/** Why a staged row is born DEAD_LETTER instead of PENDING: a pre-launch hold or a suppression. */
export interface StagingVerdict {
  held: boolean;
  suppressed?: EmailSuppressionReason;
}

/** A message with its verdict, read before the transaction that stages it. */
export interface ScreenedEmail {
  message: RenderedEmail;
  verdict: StagingVerdict;
}

function stagingVerdict(
  emailType: string,
  heldDomain: string | null,
  suppressed: EmailSuppressionReason | undefined,
): StagingVerdict {
  if (heldDomain) {
    logHeld(emailType, heldDomain);
    return { held: true };
  }
  if (suppressed) {
    console.warn(
      `[email] ${emailType} not sent: recipient is suppressed (${suppressed})`,
    );
    return { held: false, suppressed };
  }
  return { held: false };
}

function stagedRowData(
  payload: RenderedEmail,
  emailType: string,
  verdict: StagingVerdict,
  entityRef: string | undefined,
) {
  const refusal = verdict.held
    ? HELD_PRE_LAUNCH
    : verdict.suppressed
      ? `suppressed:${verdict.suppressed}`
      : null;
  return {
    recipient: payload.to,
    fromAddress: payload.from,
    replyTo: payload.replyTo ?? null,
    subject: payload.subject,
    ...storedBodies(payload, emailType),
    ...storedRequestColumns(payload),
    ...deliveryColumns(payload.deliveryPolicy),
    emailType,
    status: refusal ? ("DEAD_LETTER" as const) : ("PENDING" as const),
    nextRetryAt: new Date(Date.now() + 60_000),
    lastError: refusal,
    entityRef: entityRef ?? null,
  };
}

function stagedEmailOf(
  id: string,
  payload: RenderedEmail,
  emailType: string,
  verdict: StagingVerdict,
): StagedEmail {
  const idempotencyKey = idempotencyKeyFor(payload, emailType, id);
  if (verdict.held) return { id, idempotencyKey, held: true };
  return verdict.suppressed
    ? { id, idempotencyKey, suppressed: verdict.suppressed }
    : { id, idempotencyKey };
}

/** {@link stage}'s hold and suppression verdicts for `messages`, in one read. */
export async function screenForStaging(
  messages: RenderedEmail[],
  emailType: string,
  db?: SuppressionReader,
): Promise<ScreenedEmail[]> {
  const payloads = messages.map(asSent);
  const heldDomains = payloads.map((payload) =>
    heldRecipientDomain(recipientsOf(payload)),
  );
  const suppressed = await findSuppressed(
    payloads.filter((_, i) => !heldDomains[i]).map((payload) => payload.to),
    db,
  );
  return payloads.map((payload, i) => ({
    message: messages[i],
    verdict: stagingVerdict(
      emailType,
      heldDomains[i],
      heldDomains[i] ? undefined : suppressed.get(normaliseEmail(payload.to)),
    ),
  }));
}

/** Stages screened messages inside `tx` in one insert, in their order. */
export async function stageScreened(
  tx: Pick<Tx, "emailOutbox">,
  screened: ScreenedEmail[],
  emailType: string,
  entityRef: string,
): Promise<StagedEmail[]> {
  if (screened.length === 0) return [];
  const payloads = screened.map(({ message }) => asSent(message));
  const rows = await tx.emailOutbox.createManyAndReturn({
    data: payloads.map((payload, i) =>
      stagedRowData(payload, emailType, screened[i].verdict, entityRef),
    ),
    select: { id: true, recipient: true },
  });
  // Rows are matched back by recipient; one address's rows keep insert order.
  const idsByRecipient = new Map<string, string[]>();
  for (const row of rows) {
    idsByRecipient.set(row.recipient, [
      ...(idsByRecipient.get(row.recipient) ?? []),
      row.id,
    ]);
  }
  return payloads.map((payload, i) => {
    const id = idsByRecipient.get(payload.to)?.shift();
    if (!id) throw new Error(`[email] ${emailType} staged row missing`);
    return stagedEmailOf(id, payload, emailType, screened[i].verdict);
  });
}

/** The recipient of a message whose template threw before it could be staged. */
export interface UnrenderedEmail {
  from: string;
  to: string;
  deliveryPolicy?: EmailDeliveryPolicy;
}

/**
 * Records, inside `tx`, a required message that failed to render: a body-less
 * `DEAD_LETTER` row that Needs attention lists and replay refuses.
 */
export async function stageRenderFailure(
  tx: Pick<Tx, "emailOutbox">,
  unrendered: UnrenderedEmail,
  emailType: string,
  entityRef: string | null,
): Promise<void> {
  await tx.emailOutbox.create({
    data: {
      recipient: unrendered.to,
      fromAddress: unrendered.from,
      subject: `Not rendered: ${emailType}`,
      htmlBody: "",
      textBody: null,
      ...deliveryColumns(unrendered.deliveryPolicy),
      emailType,
      status: "DEAD_LETTER",
      lastError: RENDER_FAILED,
      entityRef,
    },
    select: { id: true },
  });
}

// AbortSignal.timeout rejects with a DOMException named TimeoutError; a
// caller-supplied signal aborts with AbortError. Either way: not a failure.
// Duck-typed on `name`: a DOMException is not `instanceof Error` in every realm.
function isAbort(error: unknown): boolean {
  const name =
    error && typeof error === "object"
      ? (error as { name?: unknown }).name
      : null;
  return name === "AbortError" || name === "TimeoutError";
}

/** An inline attempt settles a fresh row only: once the relay spent an attempt on it, its outcome stands. */
function inlineRow(id: string) {
  return { id, status: UNSETTLED, attempts: 0 };
}

// Best-effort and conditional: a row the relay already settled is left alone,
// and a lost write only costs a duplicate that Resend's key dedupes.
async function settleRow(
  staged: StagedEmail,
  emailType: string,
  data: Prisma.EmailOutboxUpdateManyMutationInput,
): Promise<void> {
  try {
    await prisma.emailOutbox.updateMany({ where: inlineRow(staged.id), data });
  } catch (updateError) {
    console.error(`[email] ${emailType} row update failed:`, updateError);
  }
}

/**
 * Rereads the account policy and suppression just before a send; null means
 * send. A refusal dead-letters the row; a failed read leaves it pending (no
 * send) for the relay, which runs the same recheck.
 */
async function recheckRecipient(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
): Promise<DeliverResult | null> {
  let refusal: EmailPolicyRefusedError | EmailSuppressedError | null = null;
  try {
    const policy = await emailPolicyRefusal(
      payload.deliveryPolicy ?? null,
      payload.to,
      prisma,
      emailType,
    );
    if (policy) {
      refusal = new EmailPolicyRefusedError(policy);
    } else {
      const suppression = await findSuppression(payload.to, prisma);
      if (suppression) refusal = new EmailSuppressedError(suppression.reason);
    }
  } catch (readError) {
    console.error(`[email] ${emailType} recipient recheck failed:`, readError);
    if (!staged) {
      await recordFailedEmail(payload, emailType, readError);
      return { success: false, error: readError, staged: false };
    }
    const reason =
      readError instanceof Error ? readError.message : String(readError);
    await settleRow(staged, emailType, {
      lastError: `recipient recheck failed: ${reason}`,
    });
    return { success: false, error: readError, staged: true };
  }
  if (!refusal) return null;
  console.warn(`[email] ${emailType} not sent: ${refusal.message}`);
  if (staged) {
    await settleRow(staged, emailType, {
      status: "DEAD_LETTER",
      lastError: refusal.message,
    });
  }
  return { success: false, error: refusal, staged: staged !== null };
}

// The relay never replays a credential email, so its send gets one in-process retry.
// Two 8 s auth attempts plus this cap stay well inside Netlify's 60 s function limit.
const CREDENTIAL_RETRY_MAX_WAIT_MS = 3_000;
const CREDENTIAL_RETRY_WAIT_MS = 1_000;

/** A credential send Resend may have accepted: dead-lettered, never replayed. */
export const DELIVERY_UNCONFIRMED = "review:delivery_unconfirmed";

// `mayHaveSent`: the call timed out, or Resend was still processing the same key.
// `definite`: Resend answered with a refusal, so it did not accept the message.
// `pauseMs`: the refusal's Retry-After, which a rate-limit stop lasts.
// `headers`: the response's, whose quota counts are recorded after the send.
type SendOutcome =
  | {
      ok: true;
      data: CreateEmailResponse;
      headers: Record<string, string> | null;
    }
  | {
      ok: false;
      headers: Record<string, string> | null;
      error: unknown;
      kind: ResendErrorClass;
      retryWaitMs: number | null;
      mayHaveSent: boolean;
      definite: boolean;
      pauseMs: number | null;
    };

/** How long to wait before a retry may help, or null when it cannot (quota, other 4xx). */
function retryWaitMs(
  kind: ResendErrorClass,
  headers: Record<string, string> | null,
): number | null {
  if (kind === "rate_limited") {
    // Retrying before Retry-After is refused again: only a pause the wait covers is retried.
    const pause = retryAfterMs(headers);
    return pause !== null && pause <= CREDENTIAL_RETRY_MAX_WAIT_MS
      ? pause
      : null;
  }
  return kind === "transient" ? CREDENTIAL_RETRY_WAIT_MS : null;
}

async function sendOnce(
  client: Resend,
  request: WireRequest,
  idempotencyKey: string,
  budgetMs: number,
): Promise<SendOutcome> {
  // Created here, not inline, so a send the SDK swallowed into a generic
  // "could not be resolved" error can still be recognised as our own abort.
  const signal = AbortSignal.timeout(budgetMs);
  try {
    // The SDK's post() spreads these options into fetch, so the signal really
    // aborts a slow call; its option type just does not declare it.
    const data = await client.emails.send(request, {
      idempotencyKey,
      signal,
    } as CreateEmailRequestOptions);
    // Resend resolves (does not throw) on API-level errors; its name stays in
    // the text so lastError says which refusal it was.
    if (!data.error) return { ok: true, data, headers: data.headers };
    if (signal.aborted) {
      throw new DOMException(
        `send exceeded its ${budgetMs} ms budget`,
        "TimeoutError",
      );
    }
    const kind = classifyResendError(data.error);
    return {
      ok: false,
      error: new Error(resendErrorText(data.error)),
      kind,
      headers: data.headers,
      retryWaitMs: retryWaitMs(kind, data.headers),
      mayHaveSent: kind === "in_flight",
      definite: isDefiniteRefusal(data.error),
      pauseMs: retryAfterMs(data.headers),
    };
  } catch (error) {
    const aborted = isAbort(error);
    return {
      ok: false,
      error,
      kind: "transient",
      headers: null,
      retryWaitMs: aborted ? CREDENTIAL_RETRY_WAIT_MS : null,
      mayHaveSent: aborted,
      definite: false,
      pauseMs: null,
    };
  }
}

interface SendTarget {
  client: Resend;
  staged: StagedEmail | null;
  payload: RenderedEmail;
  emailType: string;
  idempotencyKey: string;
  budgetMs: number;
  /** Set when this attempt holds the trial send; its success ends the stop. */
  trial: { until: Date | null };
  /** Set when the gate let this send past a line to learn whether the month has turned. */
  probe: boolean;
  /** The row's anchor as this send holds it, and whether this send set it. */
  anchor: { at: Date | null; set: boolean };
  /** A refusal recorded before the retry started a stop staff must hear of. */
  stopAlert: boolean;
}

// A sign-up code whose first send timed out is not resent: a newer request may
// have replaced it, and the current challenge is not readable through Better Auth's API.
function retriesCredential(
  emailType: string,
  first: Extract<SendOutcome, { ok: false }>,
): boolean {
  if (first.retryWaitMs === null || !carriesCredential(emailType)) return false;
  return !(emailType === "EMAIL_VERIFICATION" && first.mayHaveSent);
}

/** The outbox row states that are settled; an anchor is never written on one. */
const SETTLED_STATUSES: ("SENT" | "DEAD_LETTER")[] = ["SENT", "DEAD_LETTER"];

/** What the last check before a call found, for the caller to act on. */
type BeforeCall =
  | { go: true }
  | { go: false; closed: Extract<SendingGate, { open: false }> }
  | { go: false; changed: true }
  | { go: false; failed: unknown };

/**
 * The last step before each provider call ({@link confirmDispatch}): the
 * admission this send holds, then the row's anchor written only on the copy
 * this send holds (still unsettled, unattempted by the relay, with the anchor
 * it knows and the message it was staged with). An admission that is gone passes the gate once more; a stop or a
 * reserve that holds now, or a changed row, makes no call.
 */
async function beforeCall(target: SendTarget): Promise<BeforeCall> {
  for (let pass = 0; pass < 2; pass += 1) {
    const at = new Date();
    let verdict;
    try {
      verdict = await confirmDispatch(
        prisma,
        target.trial.until,
        async (tx) => {
          if (!target.staged) return true;
          const { count } = await tx.emailOutbox.updateMany({
            where: {
              id: target.staged.id,
              attempts: 0,
              firstAttemptAt: target.anchor.at,
              // An erasure can redact a row without settling it: each redaction changes one of these.
              recipient: target.payload.to,
              subject: target.payload.subject,
              replyTo: target.payload.replyTo ?? null,
              NOT: { status: { in: SETTLED_STATUSES } },
            },
            data: { firstAttemptAt: target.anchor.at ?? at },
          });
          return count === 1;
        },
        {
          tier: tierOf(target.payload, target.emailType),
          count: 1,
          probe: target.probe,
        },
      );
    } catch (error) {
      return { go: false, failed: error };
    }
    if (verdict === "go") {
      if (target.staged && target.anchor.at === null) {
        target.anchor = { at, set: true };
      }
      return { go: true };
    }
    if (target.trial.until) await releaseTrial(prisma, target.trial.until);
    target.trial.until = null;
    if (verdict === "changed") return { go: false, changed: true };
    let gate: SendingGate;
    try {
      gate = await gateFor(
        target.emailType,
        tierOf(target.payload, target.emailType),
      );
    } catch (error) {
      return { go: false, failed: error };
    }
    if (!gate.open) return { go: false, closed: gate };
    target.trial.until = gate.trialUntil;
    target.probe = gate.probe === true;
  }
  return { go: false, failed: new Error("the sending gate kept changing") };
}

/** Returned by `attempt()` in place of a send when its outbox row changed after it was staged: an erasure, or the relay took it. */
export class EmailRowChangedError extends Error {
  constructor() {
    super("not sent: its outbox row changed before the send");
    this.name = "EmailRowChangedError";
  }
}

/** Resend took nothing, so the row goes back to unstarted before the retry's own check: whatever ends it now, it does not read as possibly delivered. Best-effort. */
async function clearRefusedAnchor(target: SendTarget): Promise<void> {
  const { staged, anchor, emailType } = target;
  if (!staged || !anchor.set) return;
  try {
    const { count } = await prisma.emailOutbox.updateMany({
      where: { ...inlineRow(staged.id), firstAttemptAt: anchor.at },
      data: { firstAttemptAt: null },
    });
    if (count === 1) target.anchor = { at: null, set: false };
  } catch (error) {
    console.error(`[email] ${emailType} anchor not cleared:`, error);
  }
}

/** One send, then one retry for a credential email; `refused` when the recheck before it stopped it. */
async function sendWithRetry(
  target: SendTarget,
): Promise<{ outcome: SendOutcome; refused: DeliverResult | null }> {
  const { client, staged, payload, emailType, idempotencyKey, budgetMs } =
    target;
  const request = wireRequestOf(payload);
  const first = await sendOnce(client, request, idempotencyKey, budgetMs);
  if (first.ok || !retriesCredential(emailType, first)) {
    return { outcome: first, refused: null };
  }
  // The account hears of a refusal before this send waits to retry it; the refusal ends any trial this send held.
  if (isStopClass(first.kind)) {
    target.stopAlert ||= await recordRefusal({ ...first, kind: first.kind });
    target.trial.until = null;
  }
  if (first.definite) await clearRefusedAnchor(target);
  const waitMs = first.retryWaitMs ?? CREDENTIAL_RETRY_WAIT_MS;
  console.warn(`[email] ${emailType} send failed; retrying in ${waitMs} ms`);
  await sleep(waitMs);
  // A complaint or bounce can land during the wait, and so can a stop.
  const refused = await recheckRecipient(staged, payload, emailType);
  if (refused) return { outcome: first, refused };
  // The retry is a call like the first: its admission and its row are checked again right before it.
  const ready = await beforeCall(target);
  if (!ready.go) {
    // A first attempt Resend may have accepted stays unconfirmed, never "not sent".
    if (first.mayHaveSent || "failed" in ready) {
      return { outcome: first, refused: null };
    }
    if ("changed" in ready) {
      return {
        outcome: first,
        refused: {
          success: false,
          error: new EmailRowChangedError(),
          staged: staged !== null,
        },
      };
    }
    return {
      outcome: first,
      refused: await holdFor(staged, payload, emailType, ready.closed),
    };
  }
  // The same key: a first attempt Resend did accept is not a second email.
  const second = await sendOnce(client, request, idempotencyKey, budgetMs);
  if (second.ok) return { outcome: second, refused: null };
  return {
    outcome: {
      ...second,
      mayHaveSent: second.mayHaveSent || first.mayHaveSent,
      definite: second.definite && first.definite,
    },
    refused: null,
  };
}

/** Dead-letters a credential row Resend may have accepted; its key stays with the row. */
async function settleUnconfirmed(
  staged: StagedEmail,
  emailType: string,
  error: unknown,
): Promise<void> {
  const reason = errorText(error);
  console.warn(`[email] ${emailType} delivery unconfirmed: ${reason}`);
  await settleRow(staged, emailType, {
    status: "DEAD_LETTER",
    lastError: `${DELIVERY_UNCONFIRMED}: ${reason}`,
  });
}

type FailedSend = Extract<SendOutcome, { ok: false }>;

/** A failure before any send: no key, or the anchor write failed. The row stays PENDING. */
async function failBeforeSend(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
  error: unknown,
  kind: SendFailureKind,
): Promise<DeliverResult> {
  console.error(`[email] ${emailType} failed:`, error);
  const message = errorText(error);
  if (staged) await settleRow(staged, emailType, { lastError: message });
  else await recordFailedEmail(payload, emailType, error);
  return {
    success: false,
    error,
    staged: staged !== null,
    failure: { kind, message },
  };
}

/** The stop for a refusal that a retry follows, recorded as it arrives; true when staff must hear of it. */
async function recordRefusal(
  outcome: FailedSend & { kind: StopClass },
): Promise<boolean> {
  const refusedAt = new Date();
  const recorded = await stopSending(
    prisma,
    {
      ...stopDeadline(outcome.kind, refusedAt, outcome.pauseMs),
      refusal: errorText(outcome.error),
      refusedAt,
    },
    async () => 0,
  );
  return recorded?.alert === true;
}

/**
 * A quota or rate refusal: the stop and the row's outcome in one transaction.
 * The row waits for the deadline with its attempts as they were; a credential
 * row, which is never replayed, is recorded as not sent. True when staff must
 * hear of the stop this refusal started.
 */
/** A refused row's outcome: credential mail is never replayed, and one Resend may have accepted stays unconfirmed. */
function stopRowOutcome(
  emailType: string,
  outcome: FailedSend,
  stop: SendingStop,
  clearAnchor: { firstAttemptAt?: null },
): Prisma.EmailOutboxUpdateManyMutationInput {
  const message = errorText(outcome.error);
  if (!carriesCredential(emailType)) {
    return {
      status: "RETRY",
      nextRetryAt: stop.until,
      lastError: stoppedError(stop.reason, message),
      ...clearAnchor,
    };
  }
  return {
    status: "DEAD_LETTER",
    lastError: outcome.mayHaveSent
      ? `${DELIVERY_UNCONFIRMED}: ${message}`
      : stoppedError(stop.reason, message),
    ...clearAnchor,
  };
}

async function settleStop(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
  outcome: FailedSend & { kind: StopClass },
  clearAnchor: { firstAttemptAt?: null },
): Promise<boolean> {
  const refusedAt = new Date();
  const message = errorText(outcome.error);
  const stopped = await stopSending(
    prisma,
    {
      ...stopDeadline(outcome.kind, refusedAt, outcome.pauseMs),
      refusal: message,
      refusedAt,
    },
    async (tx, stop) => {
      if (!staged) return 0;
      const { count } = await tx.emailOutbox.updateMany({
        where: inlineRow(staged.id),
        data: stopRowOutcome(emailType, outcome, stop, clearAnchor),
      });
      return count;
    },
  );
  if (!staged && !carriesCredential(emailType)) {
    await recordFailedEmail(
      payload,
      emailType,
      outcome.error,
      stopped?.stop.until,
    );
  }
  return stopped?.alert === true;
}

/**
 * Settles a send Resend did not accept: terminal dead-letters, a quota or rate
 * refusal stops all sending, anything else stays PENDING for the relay. A
 * definite refusal clears the anchor this call set; a timeout leaves the row.
 * True when the refusal started a stop staff must hear of.
 */
async function settleFailedSend(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
  outcome: FailedSend,
  anchorSet: boolean,
  budgetMs: number,
): Promise<boolean> {
  // A refusal keeps its account stop, whatever an earlier attempt of this message did.
  if (isStopClass(outcome.kind)) {
    console.error(`[email] ${emailType} failed:`, outcome.error);
    const clearAnchor: { firstAttemptAt?: null } =
      anchorSet && outcome.definite ? { firstAttemptAt: null } : {};
    return settleStop(
      staged,
      payload,
      emailType,
      { ...outcome, kind: outcome.kind },
      clearAnchor,
    );
  }
  if (staged && outcome.mayHaveSent && carriesCredential(emailType)) {
    await settleUnconfirmed(staged, emailType, outcome.error);
    return false;
  }
  if (isAbort(outcome.error)) {
    console.warn(
      `[email] ${emailType} inline send timed out after ${budgetMs} ms; left for the relay`,
    );
    if (!staged) await recordFailedEmail(payload, emailType, outcome.error);
    return false;
  }
  console.error(`[email] ${emailType} failed:`, outcome.error);
  const clearAnchor: { firstAttemptAt?: null } =
    anchorSet && outcome.definite ? { firstAttemptAt: null } : {};
  const { kind } = outcome;
  if (!staged) {
    await recordFailedEmail(payload, emailType, outcome.error);
    return false;
  }
  // Resend holds an earlier request under this key, so the message may have been delivered.
  if (kind === "idempotency_mismatch") {
    await settleRow(staged, emailType, {
      status: "DEAD_LETTER",
      lastError: `${IDEMPOTENCY_MISMATCH}: ${errorText(outcome.error)}`,
    });
    return false;
  }
  await settleRow(staged, emailType, {
    ...(terminalReason(kind) ? { status: "DEAD_LETTER" as const } : {}),
    lastError: errorText(outcome.error),
    ...clearAnchor,
  });
  return false;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The gate for this message: credential mail by its request's rule, everything else by the trial rule and its tier's reserve line. */
function gateFor(emailType: string, tier: MailTier): Promise<SendingGate> {
  return carriesCredential(emailType)
    ? passCredentialGate(prisma, sleep)
    : passSendingGate(prisma, new Date(), tier);
}

function tierOf(payload: RenderedEmail, emailType: string): MailTier {
  return mailTier({
    emailType,
    deliveryCategory: payload.deliveryPolicy?.category ?? null,
  });
}

/** No call while the message's tier is past its share of the quota: it waits, queued, for the window or for room. */
async function holdForReserve(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
  hold: TierHold,
): Promise<DeliverResult> {
  const error = new EmailReservedError(hold);
  const releaseAt = reserveReleaseAt(hold, new Date());
  console.warn(`[email] ${emailType} not sent: ${error.message}`);
  if (staged) {
    await settleRow(staged, emailType, {
      nextRetryAt: releaseAt,
      lastError: reservedError(hold),
    });
  } else {
    await recordFailedEmail(payload, emailType, error, releaseAt);
  }
  return { success: false, error, staged: staged !== null };
}

/** A closed gate's outcome: the stop's, or the reserve's. */
function holdFor(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
  gate: Extract<SendingGate, { open: false }>,
): Promise<DeliverResult> {
  return "stop" in gate
    ? holdForStop(staged, payload, emailType, gate.stop)
    : holdForReserve(staged, payload, emailType, gate.reserve);
}

/** No call while sending is stopped: a credential row is recorded as not sent (it is never replayed), other mail waits for the deadline. */
async function holdForStop(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
  stop: SendingStop,
): Promise<DeliverResult> {
  const error = new EmailSendingStoppedError(stop);
  const lastError = stoppedError(
    stop.reason,
    `not sent while sending is stopped until ${stop.until.toISOString()}`,
  );
  console.warn(`[email] ${emailType} not sent: ${error.message}`);
  if (staged && carriesCredential(emailType)) {
    await settleRow(staged, emailType, { status: "DEAD_LETTER", lastError });
  } else if (staged) {
    await settleRow(staged, emailType, { nextRetryAt: stop.until, lastError });
  } else if (!carriesCredential(emailType)) {
    await recordFailedEmail(payload, emailType, error, stop.until);
  }
  return { success: false, error, staged: staged !== null };
}

/** Passes the sending stop's gate before the first provider call. */
async function openGate(
  staged: StagedEmail | null,
  payload: RenderedEmail,
  emailType: string,
): Promise<
  { trialUntil: Date | null; probe: boolean } | { result: DeliverResult }
> {
  let gate: SendingGate;
  try {
    gate = await gateFor(emailType, tierOf(payload, emailType));
  } catch (error) {
    return {
      result: await failBeforeSend(
        staged,
        payload,
        emailType,
        error,
        "transient",
      ),
    };
  }
  if (gate.open) {
    return { trialUntil: gate.trialUntil, probe: gate.probe === true };
  }
  return { result: await holdFor(staged, payload, emailType, gate) };
}

/**
 * Phase two: one inline send under a time budget, plus one retry for a
 * credential email after a 429, 5xx, timeout or connection error. No send
 * while the account's sending is stopped or the message's tier is past its
 * reserve line (the row then waits for the window). Success marks the row
 * SENT with the Resend id; a terminal error dead-letters it; a quota or rate
 * refusal stops all sending and the row waits for the deadline; a transient
 * error leaves it PENDING with `lastError`; a timeout leaves it PENDING and
 * untouched (the relay finishes the job and the idempotency key makes a late
 * duplicate harmless), except a credential row, which the relay cannot resend
 * and is dead-lettered as unconfirmed. Never throws, and never reports a
 * failed send: it returns its `failure` and the caller reports once. The quota
 * counts each answer carries are recorded; the one write that first crosses a
 * reserve line reports that, once for the whole account, into `opts.report`
 * when the caller reports once for its run.
 */
export async function attempt(
  staged: StagedEmail | null,
  message: RenderedEmail,
  emailType: string,
  opts: { budgetMs: number; report?: Pick<RunReport, "add"> },
): Promise<DeliverResult> {
  // The row is already DEAD_LETTER; the refusal is the intended outcome, so
  // no send and no row write.
  if (staged?.suppressed) {
    return {
      success: false,
      error: new EmailSuppressedError(staged.suppressed),
      staged: true,
    };
  }
  // A held message never reaches Resend; an unstaged one is logged here instead.
  if (staged?.held) {
    return { success: false, error: new EmailHeldError(), staged: true };
  }
  const heldDomain = heldRecipientDomain(recipientsOf(message));
  if (heldDomain) {
    if (!staged) logHeld(emailType, heldDomain);
    return {
      success: false,
      error: new EmailHeldError(),
      staged: staged !== null,
    };
  }
  const payload = asSent(message);
  const refused = await recheckRecipient(staged, payload, emailType);
  if (refused) return refused;
  const idempotencyKey =
    staged?.idempotencyKey ?? idempotencyKeyFor(payload, emailType);
  const client = getResendClient();
  if (!client) {
    return failBeforeSend(
      staged,
      payload,
      emailType,
      new EmailNotConfiguredError(),
      "not_configured",
    );
  }
  const gate = await openGate(staged, payload, emailType);
  if ("result" in gate) return gate.result;
  const target: SendTarget = {
    client,
    staged,
    payload,
    emailType,
    idempotencyKey,
    budgetMs: opts.budgetMs,
    trial: { until: gate.trialUntil },
    probe: gate.probe,
    anchor: { at: null, set: false },
    stopAlert: false,
  };
  // Inline attempts follow staging in the same request, so no window check here.
  const ready = await beforeCall(target);
  if (!ready.go) {
    if ("failed" in ready) {
      // No call is made: a trial claimed for this send is freed for the next sender.
      if (target.trial.until) await releaseTrial(prisma, target.trial.until);
      return failBeforeSend(
        staged,
        payload,
        emailType,
        ready.failed,
        "transient",
      );
    }
    if ("changed" in ready) {
      console.warn(`[email] ${emailType} not sent: its outbox row changed`);
      return {
        success: false,
        error: new EmailRowChangedError(),
        staged: staged !== null,
      };
    }
    return holdFor(staged, payload, emailType, ready.closed);
  }
  const { outcome, refused: refusedRetry } = await sendWithRetry(target);
  // Every answer may carry the quota counts; an accepted message counts without them.
  await noteSendQuota(
    prisma,
    outcome.headers,
    { accepted: outcome.ok ? 1 : 0, trialUntil: target.trial.until },
    opts.report,
  );
  if (refusedRetry) return refusedRetry;
  if (!outcome.ok) {
    const stopAlert =
      (await settleFailedSend(
        staged,
        payload,
        emailType,
        outcome,
        target.anchor.set,
        opts.budgetMs,
      )) || target.stopAlert;
    return {
      success: false,
      error: outcome.error,
      staged: staged !== null,
      failure: {
        kind: outcome.kind,
        message: errorText(outcome.error),
        ...(stopAlert ? { stopAlert: true as const } : {}),
      },
    };
  }
  const { data } = outcome;
  const resendId = data.data?.id ?? null;
  console.log(`[email] ${emailType} sent id=${resendId ?? "unknown"}`);
  if (staged) {
    await settleRow(staged, emailType, {
      status: "SENT",
      sentAt: new Date(),
      resendId,
      lastError: null,
    });
  }
  return { success: true, data, staged: staged !== null };
}

/** {@link deliver} without its report, for a fan-out that reports once per call. */
export async function deliverUnreported(
  message: RenderedEmail,
  emailType: string,
  opts: DeliverOptions = {},
): Promise<DeliverResult> {
  if (await overRecipientCap(message.to, emailType)) {
    return { success: false, error: new EmailRecipientCappedError() };
  }
  const staged = await stage(message, emailType, {
    entityRef: opts.entityRef,
    quiet: true,
  });
  const result = await deliverStaged(staged, message, emailType, opts);
  return staged ? result : { ...result, stageFailed: "outbox row not written" };
}

async function deliverStaged(
  staged: StagedEmail | null,
  message: RenderedEmail,
  emailType: string,
  opts: DeliverOptions,
): Promise<DeliverResult> {
  if (opts.deferAttempt && staged) {
    if (staged.suppressed) {
      return {
        success: false,
        error: new EmailSuppressedError(staged.suppressed),
        staged: true,
      };
    }
    if (staged.held) {
      return { success: false, error: new EmailHeldError(), staged: true };
    }
    return {
      success: true,
      staged: true,
      stagedRow: staged,
      stagedEmail: staged,
    };
  }
  return attempt(staged, message, emailType, {
    budgetMs: opts.budgetMs ?? EMAIL_BUDGET_MS.AUTH,
    report: opts.report,
  });
}

/**
 * The single send core every sender and job goes through: `stage` then
 * `attempt`, so the row exists before the send. Never throws: any failure
 * (missing key included) leaves the rendered message on its row and returns
 * `{ success: false }`, reported once when it is terminal, a missing key or a
 * quota. A caller that owns a transaction stages inside it and attempts after
 * commit. Mail a stranger can aim, past its per-recipient daily cap, is dropped
 * before staging (`recipient-cap.ts`).
 */
export async function deliver(
  message: RenderedEmail,
  emailType: string,
  opts: DeliverOptions = {},
): Promise<DeliverResult> {
  const report = createRunReport();
  const result = await deliverUnreported(message, emailType, {
    ...opts,
    report,
  });
  const failures: SendFailure[] = [];
  if (!result.success && result.failure) failures.push(result.failure);
  if (result.stageFailed) {
    failures.push({ kind: "stage_failed", message: result.stageFailed });
  }
  report.addFailures(emailType, failures);
  report.flush();
  return result;
}
