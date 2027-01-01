/** Verified change of a customer's email, and its undo: docs/authentication/email-change.md. */
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { scheduleAfter } from "@/lib/api/after-safe";
import {
  singleUseTokensOf,
  storedVerificationIdentifier,
  verificationsOf,
} from "@/lib/auth/verification-rows";
import { clearMoveRequestTx } from "@/lib/auth/company-address-wait";
import type { EmailChangeRefusal } from "@/lib/auth/email-change-contract";
import { deriveAuthKey, safeEquals } from "@/lib/auth/link-signing";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { freeUnverifiedAddress } from "@/lib/auth/purge-unverified-users";
import {
  stampSessionEnds,
  type EndedSessions,
} from "@/lib/auth/session-access-log";
import { revokeAllUserSessions } from "@/lib/auth/session-revoke";
import type { SecurityEvent } from "@/lib/auth/security-email";
import { stageSecurityEvent } from "@/lib/auth/stage-security-event";
import { withdrawErasuresSinceTx } from "@/lib/compliance/erasure/keep-account";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import type { StagedSend } from "@/lib/email";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import { overRecipientCap } from "@/lib/email/recipient-cap";
import {
  stagePreparedEmails,
  type PreparedRecipientEmails,
} from "@/lib/email/send-to-recipients";
import { prepareEmailReplacedNotice } from "@/lib/email/senders/security";
import { moveAccountSubscription } from "@/lib/newsletter/consent-link";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
import prisma, { type Tx } from "@/lib/prisma";
import { isSsoProviderId } from "@/lib/sso/account-domain";
import { emailDomain } from "@/lib/sso/domains";

const CODE_TTL_MINUTES = 10;
const MAX_TRIES = 5;
const UNDO_WINDOW_MS = 7 * 24 * 3_600_000;

// Each row's value starts with `<user id>:`, so `verificationsOf` finds everything the account holds.
const pendingIdentifier = (userId: string) =>
  storedVerificationIdentifier(`email-change-${userId}`);
const undoIdentifier = (oldEmail: string) =>
  storedVerificationIdentifier(`email-change-undo-${oldEmail}`);
const undoLinkIdentifier = (token: string) =>
  storedVerificationIdentifier(`email-change-undo-link-${token}`);

const fromNow = (ms: number) => new Date(Date.now() + ms);

/** Binds the code to the account and the address it was mailed to, so the row alone reveals none. */
function codeHash(userId: string, email: string, code: string): string {
  const key = deriveAuthKey("familiarise/email-change-code/v1");
  if (!key) throw new Error("BETTER_AUTH_SECRET is not set");
  return createHmac("sha256", key)
    .update(`${userId}|${email}|${code}`)
    .digest("hex");
}

const ACCOUNT = {
  id: true,
  email: true,
  name: true,
  timezone: true,
  role: true,
  accounts: { select: { providerId: true } },
} as const;

/** The live account, its row locked: every change and undo of one account waits for the other. */
export async function lockAccount(tx: Tx, userId: string) {
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
  return tx.user.findFirst({
    where: { id: userId, erasedAt: null },
    select: ACCOUNT,
  });
}
export type LockedAccount = NonNullable<
  Awaited<ReturnType<typeof lockAccount>>
>;

type EmailModule = typeof import("@/lib/email");

/**
 * Stages a code or link while the live account is locked, then sends it: an erasure either comes
 * first and nothing is written, or finds the row and scrubs it. Nothing happens past the daily cap.
 */
async function mailSecret(
  userId: string,
  to: string,
  emailType: "EMAIL_CHANGE_CODE" | "EMAIL_CHANGE_UNDO",
  stage: (tx: Tx, email: EmailModule) => Promise<StagedSend | null>,
): Promise<void> {
  if (await overRecipientCap(to, emailType)) return;
  // Loaded on send so the email stack stays out of the route's graph.
  const email = await import("@/lib/email");
  const staged = await prisma.$transaction(async (tx) =>
    (await lockAccount(tx, userId)) ? stage(tx, email) : null,
  );
  await email.attemptStagedEmail(staged, EMAIL_BUDGET_MS.AUTH);
}

/** Judged from the account and the domains alone, before any look-up of the address, so it names no account. */
async function changeRefusal(
  tx: Tx,
  account: LockedAccount,
  email: string,
): Promise<EmailChangeRefusal | null> {
  if (isBackofficeRole(account.role)) return "STAFF_EMAIL";
  if (account.email === email) return "EMAIL_UNCHANGED";
  if (account.accounts.some((a) => isSsoProviderId(a.providerId))) {
    return "SSO_MANAGED_EMAIL";
  }
  const domains = [account.email, email].flatMap((e) => emailDomain(e) ?? []);
  const claimed = await tx.orgDomainClaim.findFirst({
    where: { domain: { in: domains }, verifiedAt: { not: null } },
    select: { id: true },
  });
  return claimed ? "SSO_MANAGED_EMAIL" : null;
}

/**
 * Saves a code for `email`, replacing any earlier request, and mails it after the answer.
 * An address that already has an account gets no mail and the same answer.
 */
export async function requestEmailChange(
  userId: string,
  email: string,
): Promise<EmailChangeRefusal | null> {
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const refusal = await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, userId);
    if (!account) return "OTP_EXPIRED";
    const refused = await changeRefusal(tx, account, email);
    if (refused) return refused;
    const identifier = pendingIdentifier(userId);
    await tx.verification.deleteMany({ where: { identifier } });
    await tx.verification.create({
      data: {
        identifier,
        value: [userId, 0, codeHash(userId, email, code), email].join(":"),
        expiresAt: fromNow(CODE_TTL_MINUTES * 60_000),
      },
    });
    return null;
  });
  if (refusal) return refusal;
  void scheduleAfter(async () => {
    const holder = await prisma.user.findUnique({
      where: { email },
      select: { emailVerified: true },
    });
    if (holder?.emailVerified) return;
    await mailSecret(userId, email, "EMAIL_CHANGE_CODE", (tx, senders) =>
      senders.stageEmailChangeCodeEmail(
        { email, code, expiresInMinutes: CODE_TTL_MINUTES, userId },
        tx,
      ),
    );
  }, "auth:email-change-code");
  return null;
}

/** The address a right code proves, or the refusal; a wrong one counts, so the caller must commit it. */
async function takeCode(
  tx: Tx,
  userId: string,
  code: string,
): Promise<{ email: string } | EmailChangeRefusal> {
  const pending = await tx.verification.findFirst({
    where: {
      identifier: pendingIdentifier(userId),
      expiresAt: { gt: new Date() },
    },
  });
  if (!pending) return "OTP_EXPIRED";
  const [, triesText, hash, email] = pending.value.split(":");
  const tries = Number(triesText);
  if (tries >= MAX_TRIES) return "TOO_MANY_ATTEMPTS";
  if (safeEquals(hash, () => codeHash(userId, email, code))) return { email };
  await tx.verification.update({
    where: { id: pending.id },
    data: { value: [userId, tries + 1, hash, email].join(":") },
  });
  return tries + 1 >= MAX_TRIES ? "TOO_MANY_ATTEMPTS" : "INVALID_OTP";
}

export interface Moved {
  ended: EndedSessions[];
  notices: StagedNotificationBundle;
}

/**
 * Gives the account `to`: ends every session and emailed code or link, and stages the notice to
 * the address it leaves and the one to its owner. An address another account holds fails the write.
 */
export async function moveAccount(
  tx: Tx,
  account: LockedAccount,
  to: string,
  replaced: PreparedRecipientEmails,
  event: SecurityEvent,
): Promise<Moved> {
  await freeUnverifiedAddress(tx, to);
  await tx.user.update({
    where: { id: account.id },
    data: { email: to, emailVerified: true },
  });
  await tx.verification.deleteMany({ where: singleUseTokensOf(account) });
  await clearMoveRequestTx(tx, account.id);
  await moveAccountSubscription(tx, {
    userId: account.id,
    from: account.email,
    to,
    now: new Date(),
  });
  const { ended } = await revokeAllUserSessions(tx, account.id);
  const notices = await stageSecurityEvent(tx, account.id, event);
  notices.emails?.push({
    list: await stagePreparedEmails(tx, replaced),
    emailType: replaced.emailType,
    budgetMs: EMAIL_BUDGET_MS.AUTH,
  });
  return { ended, notices };
}

/** Renders the notice to the current address, then runs `change` with it and finishes what it did. */
async function changeAddress(
  userId: string,
  undone: boolean,
  change: (
    tx: Tx,
    account: LockedAccount,
    replaced: PreparedRecipientEmails,
  ) => Promise<Moved | EmailChangeRefusal>,
  gone: EmailChangeRefusal,
): Promise<EmailChangeRefusal | null> {
  const before = await prisma.user.findFirst({
    where: { id: userId, erasedAt: null },
    select: ACCOUNT,
  });
  if (!before) return gone;
  const replaced = await prepareEmailReplacedNotice(before, {
    kind: undone ? "undone" : "changed",
    occurredAt: new Date(),
  });
  let result: Moved | EmailChangeRefusal;
  try {
    result = await prisma.$transaction(async (tx) => {
      const account = await lockAccount(tx, userId);
      // Another change won the lock, so the notice above is addressed to the wrong place.
      if (account?.email !== before.email) return gone;
      return change(tx, account, replaced);
    });
  } catch (error) {
    if (isUniqueViolationOn(error, "email")) return "EMAIL_TAKEN";
    throw error;
  }
  if (typeof result === "string") return result;
  await stampSessionEnds(result.ended);
  await flushNotificationsAfter(result.notices, "auth:email-change");
  return null;
}

/** Moves the account to the address its code proves. The old address can undo it for 7 days. */
export function confirmEmailChange(
  userId: string,
  code: string,
): Promise<EmailChangeRefusal | null> {
  return changeAddress(
    userId,
    false,
    async (tx, account, replaced) => {
      const taken = await takeCode(tx, userId, code);
      if (typeof taken === "string") return taken;
      const refused = await changeRefusal(tx, account, taken.email);
      if (refused) return refused;
      await tx.verification.deleteMany({
        where: { identifier: pendingIdentifier(userId) },
      });
      await tx.verification.create({
        data: {
          identifier: undoIdentifier(account.email),
          value: `${userId}:${account.email}`,
          expiresAt: fromNow(UNDO_WINDOW_MS),
        },
      });
      return moveAccount(tx, account, taken.email, replaced, {
        kind: "email-changed",
      });
    },
    "OTP_EXPIRED",
  );
}

/**
 * Mails a link when `oldEmail` was replaced in the last 7 days. It runs after the answer, which is
 * always the same. The link lasts as long as the undo, so requests that use up the daily cap never
 * leave the owner without one that works.
 */
export function requestEmailChangeUndo(oldEmail: string): void {
  void scheduleAfter(async () => {
    const change = await prisma.verification.findFirst({
      where: {
        identifier: undoIdentifier(oldEmail),
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!change) return;
    const [userId] = change.value.split(":");
    const token = randomBytes(32).toString("base64url");
    await mailSecret(
      userId,
      oldEmail,
      "EMAIL_CHANGE_UNDO",
      async (tx, senders) => {
        await tx.verification.create({
          data: {
            identifier: undoLinkIdentifier(token),
            value: `${userId}:${change.id}`,
            expiresAt: change.expiresAt,
          },
        });
        return senders.stageEmailChangeUndoEmail(
          { email: oldEmail, token, userId },
          tx,
        );
      },
    );
  }, "auth:email-change-undo");
}

/**
 * Gives the account back the address the link was mailed to, whatever it was changed to since.
 * Whoever changed it knew a way in, so every password, connected sign-in and passkey goes, and so
 * does a request to erase the account made since, unless that erasure has started.
 */
export async function undoEmailChange(
  token: string,
): Promise<EmailChangeRefusal | { erasureUnderWay: true } | null> {
  const invalid = "UNDO_LINK_INVALID";
  const link = {
    identifier: undoLinkIdentifier(token),
    expiresAt: { gt: new Date() },
  };
  const found = await prisma.verification.findFirst({ where: link });
  if (!found) return invalid;
  const [userId, changeId] = found.value.split(":");
  let erasureUnderWay = false;
  const refusal = await changeAddress(
    userId,
    true,
    async (tx, account, replaced) => {
      const live = await tx.verification.findFirst({ where: link });
      const change = await tx.verification.findFirst({
        where: { id: changeId, expiresAt: { gt: new Date() } },
      });
      if (!live || !change || isBackofficeRole(account.role)) return invalid;
      const oldEmail = change.value.slice(`${userId}:`.length);
      if (oldEmail === account.email) return invalid;
      // This change, every later one, their links and a request under way; an earlier change can still be undone.
      await tx.verification.deleteMany({
        where: {
          ...verificationsOf(userId),
          createdAt: { gte: change.createdAt },
        },
      });
      await tx.account.deleteMany({ where: { userId } });
      await tx.passkey.deleteMany({ where: { userId } });
      const erasure = await withdrawErasuresSinceTx(
        tx,
        userId,
        change.createdAt,
      );
      erasureUnderWay = erasure === "under-way";
      return moveAccount(tx, account, oldEmail, replaced, {
        kind: "email-change-undone",
        erasure,
      });
    },
    invalid,
  );
  return refusal ?? (erasureUnderWay ? { erasureUnderWay } : null);
}
