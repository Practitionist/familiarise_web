import { NextResponse } from "next/server";
import { Prisma, type OrgRole, type Persona } from "@prisma/client";
import prisma from "@/lib/prisma";
import { scheduleAfter } from "@/lib/api/after-safe";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import type { StagedSend } from "@/lib/email";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  createRunReport,
  type RunReport,
  type SendFailure,
} from "@/lib/email/send-report";
import { attemptOne } from "@/lib/email/send-to-recipients";
import {
  credentialMailBlocked,
  readSendingStop,
} from "@/lib/email/sending-stop";
import {
  EMAIL_SENDING_STOPPED,
  sendingStoppedMessage,
  type SendingStopNotice,
} from "@/lib/email/sending-stop-copy";
import {
  DomainVerificationRequiredError,
  UNVERIFIED_ORG_SEAT_CAP,
} from "@/lib/enterprise/governance";
import {
  INVITATION_EMAIL_LIMIT_MESSAGE,
  INVITE_TTL_MS,
  InvitationAlreadyIssuedError,
  InvitationEmailLimitError,
  issueInvitation,
  type IssueInvitationInput,
} from "@/lib/enterprise/invitations";
import { MembershipGuardError } from "@/lib/enterprise/membership-guards";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import type {
  InvitationDailyLimitRefusalSchema,
  InvitationEmailDelivery,
} from "@/schemas/organizations";
import type { z } from "zod";

/** An entry (its invitation, then its email) starts only in this first part of a request. */
export const SEND_WINDOW_MS = 20_000;
/** The answer goes by then even while an entry is in flight: the edge abandons a silent request at about 26 s. */
export const ANSWER_BY_MS = 24_000;

export type IssueOutcome =
  | {
      kind: "issued";
      invitationId: string;
      staged: StagedSend | null;
      /** The email carries a link of its own; false when it repeats the one sent before. */
      newLink: boolean;
      expiresAt: Date;
      emailLimit: { freesAt: Date | null } | null;
      bells: StagedTrigger[];
    }
  /** Another request issued it for the same intent: its email's state, and nothing new. */
  | {
      kind: "already";
      invitationId: string;
      delivery: InvitationEmailDelivery;
    }
  | { kind: "failed"; error: string; code?: string; status?: number }
  /** A re-send refused by the daily limit: nothing was written. */
  | { kind: "limit"; freesAt: Date | null };

export interface SentEntry {
  key: string;
  ok: boolean;
  invitationId?: string;
  newLink?: boolean;
  expiresAt?: Date;
  delivery?: InvitationEmailDelivery;
  error?: string;
  code?: string;
  status?: number;
}

export interface WindowAnswer {
  entries: SentEntry[];
  /** Started but not finished when the answer went: its result is not known yet, and it finishes after the response. */
  inFlight: string[];
  /** Never started: post them again. */
  notReached: string[];
  sendingStop: SendingStopNotice | null;
  dailyLimit: { freesAt: string | null } | null;
}

/** Issues one invitation in its own Serializable transaction; a refusal is an outcome, not a throw. */
export async function issueOne(
  input: IssueInvitationInput,
): Promise<IssueOutcome> {
  try {
    const issued = await withSerializableRetry(() =>
      prisma.$transaction((tx) => issueInvitation(tx, input), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      }),
    );
    return {
      kind: "issued",
      invitationId: issued.invitation.id,
      staged: issued.stagedEmail,
      newLink: issued.newLink,
      expiresAt: issued.invitation.expiresAt,
      emailLimit: issued.emailLimit,
      bells: issued.stagedBells,
    };
  } catch (err) {
    if (err instanceof InvitationAlreadyIssuedError) {
      const { invitationId, delivery } = err;
      return { kind: "already", invitationId, delivery };
    }
    if (err instanceof InvitationEmailLimitError) {
      return { kind: "limit", freesAt: err.freesAt };
    }
    if (err instanceof MembershipGuardError) {
      return {
        kind: "failed",
        error: err.message,
        code: err.code,
        status: err.httpStatus,
      };
    }
    if (err instanceof DomainVerificationRequiredError) {
      return {
        kind: "failed",
        error: `Seat cap (${UNVERIFIED_ORG_SEAT_CAP}) reached — verify a domain to add more`,
        code: err.code,
        status: err.httpStatus,
      };
    }
    console.error("[invitations] issue failed:", err);
    return { kind: "failed", error: "Internal error", status: 500 };
  }
}

interface RunState {
  entries: SentEntry[];
  next: number;
  inFlight: string | null;
  stopped: boolean;
  limitRefused: boolean;
  sendingStop: SendingStopNotice | null;
  dailyLimit: { freesAt: Date | null } | null;
  bells: StagedTrigger[];
}

async function finishEntry(
  key: string,
  outcome: Exclude<IssueOutcome, { kind: "limit" }>,
  failures: SendFailure[],
  report: RunReport,
  state: RunState,
): Promise<SentEntry> {
  if (outcome.kind === "failed") {
    return {
      key,
      ok: false,
      error: outcome.error,
      code: outcome.code,
      status: outcome.status,
    };
  }
  if (outcome.kind === "already") {
    const { invitationId, delivery } = outcome;
    return { key, ok: true, invitationId, delivery };
  }
  state.bells.push(...outcome.bells);
  const issued = {
    key,
    ok: true,
    invitationId: outcome.invitationId,
    newLink: outcome.newLink,
    expiresAt: outcome.expiresAt,
  };
  if (outcome.emailLimit) {
    state.dailyLimit = outcome.emailLimit;
    return { ...issued, delivery: "daily_limit" };
  }
  if (!outcome.staged) return { ...issued, delivery: "not_sent" };
  const { sent, stoppedBy } = await attemptOne(
    outcome.staged,
    EMAIL_BUDGET_MS.REQUEST,
    failures,
    report,
  );
  if (stoppedBy) state.stopped = true;
  return { ...issued, delivery: sent ? "sent" : "not_sent" };
}

async function runEntries<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  issue: (item: T) => Promise<IssueOutcome>,
  startedAt: number,
  state: RunState,
): Promise<void> {
  const failures: SendFailure[] = [];
  const report = createRunReport();
  try {
    while (
      state.next < items.length &&
      !state.stopped &&
      !state.limitRefused &&
      Date.now() - startedAt < SEND_WINDOW_MS
    ) {
      const item = items[state.next];
      state.next += 1;
      const key = keyOf(item);
      state.inFlight = key;
      const outcome = await issue(item);
      if (outcome.kind === "limit") {
        // Not done: it stays with the entries not reached.
        state.next -= 1;
        state.limitRefused = true;
        state.dailyLimit = { freesAt: outcome.freesAt };
      } else {
        state.entries.push(
          await finishEntry(key, outcome, failures, report, state),
        );
      }
      state.inFlight = null;
    }
    if (state.stopped) {
      const stop = await readSendingStop(prisma);
      state.sendingStop = stop
        ? { reason: stop.reason, until: stop.until.toISOString() }
        : null;
    }
  } finally {
    report.addFailures("ORG_INVITATION", failures);
    report.flush();
  }
}

/** Resolves with the work's failure, or "late" once the answer-by time passes. */
async function answerBy(work: Promise<void>, startedAt: number): Promise<void> {
  const settled = work.then(
    () => null,
    (error: unknown) => ({ error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(
      () => resolve("late"),
      Math.max(0, startedAt + ANSWER_BY_MS - Date.now()),
    );
  });
  const first = await Promise.race([settled, late]);
  clearTimeout(timer);
  if (first !== null && first !== "late") throw first.error;
}

/**
 * Issues and emails the items one by one, within {@link SEND_WINDOW_MS} and answering by {@link ANSWER_BY_MS}.
 * It stops at a sending stop and at a re-send the daily limit refuses; bells go after the response.
 */
export async function issueAndSendWithinWindow<T>({
  items,
  keyOf,
  issue,
  startedAt,
  op,
}: {
  items: readonly T[];
  keyOf: (item: T) => string;
  issue: (item: T) => Promise<IssueOutcome>;
  startedAt: number;
  op: string;
}): Promise<WindowAnswer> {
  const state: RunState = {
    entries: [],
    next: 0,
    inFlight: null,
    stopped: false,
    limitRefused: false,
    sendingStop: null,
    dailyLimit: null,
    bells: [],
  };
  const work = runEntries(items, keyOf, issue, startedAt, state);
  void scheduleAfter(async () => {
    await work;
    for (const bell of state.bells) await attemptTrigger(bell);
  }, op);
  await answerBy(work, startedAt);
  return {
    entries: [...state.entries],
    inFlight: state.inFlight ? [state.inFlight] : [],
    notReached: items.slice(state.next).map(keyOf),
    sendingStop: state.sendingStop,
    dailyLimit: state.dailyLimit
      ? { freesAt: state.dailyLimit.freesAt?.toISOString() ?? null }
      : null,
  };
}

/** The caller as the inviter of a re-sent invitation. */
export interface Reissuer {
  org: { id: string; name: string };
  session: {
    user: { id: string; name?: string | null; email?: string | null };
  };
  member: { id: string; role: OrgRole };
}

/** An invitation sent again by `by`: its stored email, role and persona as the transaction finds them, and a new expiry; `issueInvitation` keeps or replaces its link. */
export function reissueInput(
  by: Reissuer,
  invitation: {
    id: string;
    email: string;
    role: OrgRole;
    persona: Persona | null;
  },
  origin: string,
  startedAt: number,
): IssueInvitationInput {
  return {
    orgId: by.org.id,
    orgName: by.org.name,
    email: invitation.email,
    role: invitation.role,
    persona: invitation.persona,
    expiresAt: new Date(startedAt + INVITE_TTL_MS),
    inviter: {
      userId: by.session.user.id,
      name: by.session.user.name ?? by.session.user.email ?? "An operator",
      orgMembershipId: by.member.id,
      role: by.member.role,
    },
    origin,
    emailLimit: "refuse",
    reissueId: invitation.id,
  };
}

/** 503 while the account's sending is stopped, by the rule credential mail follows; null when it can go. */
export async function sendingStoppedAnswer(): Promise<NextResponse | null> {
  const stop = await readSendingStop(prisma);
  if (!stop || !credentialMailBlocked(stop, new Date())) return null;
  const notice = { reason: stop.reason, until: stop.until.toISOString() };
  return NextResponse.json(
    {
      error: sendingStoppedMessage(notice, (at) => `${at.toISOString()} UTC`),
      code: EMAIL_SENDING_STOPPED,
      sendingStop: notice,
    },
    { status: 503 },
  );
}

/** 429 when the organisation's daily limit refused every re-send of the request; nothing was written. */
export function dailyLimitAnswer({
  freesAt,
}: {
  freesAt: string | null;
}): NextResponse {
  return NextResponse.json(
    {
      error: INVITATION_EMAIL_LIMIT_MESSAGE,
      code: "INVITE_EMAIL_DAILY_LIMIT",
      freesAt,
    } satisfies z.infer<typeof InvitationDailyLimitRefusalSchema>,
    { status: 429 },
  );
}
