/**
 * An ADMIN who lost their authenticator and backup codes asks, at the live
 * sign-in prompt (password already proven), for a one-time emailed link that
 * removes their second factor; using the link ends every session and keeps the
 * password. Every other account gets the same answer and nothing is sent.
 */
import { randomBytes } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { z } from "zod";
import prisma, { type Tx } from "@/lib/prisma";
import { scheduleAfter } from "@/lib/api/after-safe";
import { postOpsChat } from "@/lib/observability/ops-chat";
import { stampedClientIp } from "@/lib/request-ip";
import {
  emailOtpVerificationIdentifiers,
  storedVerificationIdentifier,
} from "@/lib/auth/account-lifecycle";
import { sendSecurityEventEmail } from "@/lib/auth/security-email";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
import { revokeAllUserSessions } from "@/lib/auth/session-revoke";
import {
  stampSessionEnds,
  type EndedSessions,
} from "@/lib/auth/session-access-log";
import {
  RECOVERY_LINK_INVALID,
  TWO_FACTOR_RECOVERY_CONFIRM_PATH,
  TWO_FACTOR_RECOVERY_REQUEST_PATH,
  recoveryConfirmBodySchema,
} from "@/lib/auth/two-factor-recovery-contract";
import type {
  OpsActionInput,
  recordOpsAction as RecordOpsAction,
} from "@/lib/backoffice/ops-action-log";

// The two-factor plugin's pending sign-in cookie; it names the `2fa` verification row.
const TWO_FACTOR_COOKIE = "two_factor";
// Stored hashed like every verification identifier, with value = userId, so a
// password change or an admin reset (both delete by value) kills the link.
const IDENTIFIER_PREFIX = "operator-2fa-recovery-";
const LINK_TTL_MS = 15 * 60_000;
// The mailbox alone can reset a password; recovery waits this long after one.
const PASSWORD_CHANGE_HOLD_MS = 48 * 3_600_000;

type Outcome = "requested" | "refused" | "completed";

const REASONS: Record<Outcome, string> = {
  requested: "Self-service email recovery requested at the sign-in prompt",
  refused:
    "Self-service email recovery refused: the password changed within 48 hours",
  completed: "Second factor removed with an emailed recovery link",
};

interface RecoveringAdmin {
  id: string;
  email: string;
  name: string;
}

/** Random part of a link's token; the password's version follows it, so the stored hash covers both. */
const RANDOM_LENGTH = 43;

const passwordVersionOf = (token: string) =>
  Number.parseInt(token.slice(RANDOM_LENGTH), 36);

type MintLink = (token: string, expiresAt: Date) => Promise<unknown>;

function auditRow(
  userId: string,
  outcome: Outcome,
  rest: Pick<OpsActionInput, "before" | "after">,
): OpsActionInput {
  return {
    actorUserId: userId,
    actorRole: "ADMIN",
    surface: "users.moderate",
    action: `team.member.recover-2fa.${outcome}`,
    targetKind: "User",
    targetId: userId,
    reason: REASONS[outcome],
    correlationId: `user:${userId}`,
    ...rest,
  };
}

// Loaded on use: the ops log module reaches the route helpers, which read this config.
const recordOpsAction = async (...args: Parameters<typeof RecordOpsAction>) =>
  (await import("@/lib/backoffice/ops-action-log")).recordOpsAction(...args);

function clientIp(headers: Headers | undefined): string | null {
  const ip = headers ? stampedClientIp(headers) : "unknown_ip";
  return ip === "unknown_ip" ? null : ip;
}

const where = (ip: string | null) =>
  ip ? `from ${ip}` : "from an unknown address";

const invalidLink = () =>
  new APIError("BAD_REQUEST", {
    code: RECOVERY_LINK_INVALID,
    message:
      "This link has expired or was already used. Sign in again to request a new one.",
  });

/** Runs after the answer, so its time and outcome reveal nothing about the account. */
async function startRecovery(
  userId: string,
  ip: string | null,
  mint: MintLink,
): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      twoFactorEnabled: true,
      accounts: {
        where: { providerId: "credential" },
        select: { updatedAt: true },
      },
    },
  });
  const passwordChangedAt = user?.accounts[0]?.updatedAt;
  if (user?.role !== "ADMIN" || !user.twoFactorEnabled || !passwordChangedAt) {
    return;
  }
  const availableAt = new Date(
    passwordChangedAt.getTime() + PASSWORD_CHANGE_HOLD_MS,
  );
  if (availableAt > new Date()) {
    await recordOpsAction(
      prisma,
      auditRow(user.id, "refused", {
        after: { ip, availableAt: availableAt.toISOString() },
      }),
    );
    await Promise.all([
      sendSecurityEventEmail(user, {
        kind: "two-factor-recovery-unavailable",
        availableAt,
      }),
      postOpsChat(
        `:no_entry: 2FA email recovery refused for ${user.email} ${where(ip)}: the password changed at ${passwordChangedAt.toISOString()}, so it is available from ${availableAt.toISOString()}.`,
      ),
    ]);
    return;
  }
  const token = `${randomBytes(32).toString("base64url")}${passwordChangedAt.getTime().toString(36)}`;
  const expiresAt = new Date(Date.now() + LINK_TTL_MS);
  await recordOpsAction(
    prisma,
    auditRow(user.id, "requested", {
      after: { ip, expiresAt: expiresAt.toISOString() },
    }),
  );
  await mint(token, expiresAt);
  const { sendTwoFactorRecoveryEmail } = await import("@/lib/email");
  await Promise.all([
    sendTwoFactorRecoveryEmail({
      email: user.email,
      name: user.name || "there",
      token,
      userId: user.id,
    }),
    postOpsChat(
      `:warning: 2FA email recovery requested for ${user.email} ${where(ip)}. If this was not them, act now.`,
    ),
  ]);
}

/** Rolls the reset back: the link, the account or its password is not what the request saw. */
class RecoveryRefusedError extends Error {}

/** Whether the password is still the one the link was made under; its row stays locked until the reset ends. */
async function passwordUnchanged(
  tx: Tx,
  userId: string,
  passwordVersion: number,
): Promise<boolean> {
  const rows = z.array(z.object({ updatedAt: z.date() })).parse(
    await tx.$queryRaw`
      SELECT "updatedAt" FROM "Account"
      WHERE "userId" = ${userId}::uuid AND "providerId" = 'credential' FOR UPDATE`,
  );
  return rows.length === 1 && rows[0].updatedAt.getTime() === passwordVersion;
}

/**
 * In one transaction: takes the link, clears every second factor, every other
 * pending link, challenge and emailed code of the account, and every session,
 * and saves the notices; the password stays. Any refusal or failure rolls all
 * of it back, the link included. Rows go in the order the admin's Reset 2FA
 * takes them. Null when the link cannot be used.
 */
async function resetSecondFactor(
  token: string,
  ip: string | null,
): Promise<{
  user: RecoveringAdmin;
  ended: EndedSessions[];
  notices: StagedNotificationBundle;
} | null> {
  const identifier = storedVerificationIdentifier(
    `${IDENTIFIER_PREFIX}${token}`,
  );
  const link = await prisma.verification.findFirst({
    where: { identifier, expiresAt: { gt: new Date() } },
    select: { value: true },
  });
  if (!link) return null;
  const userId = link.value;
  try {
    return await prisma.$transaction(async (tx) => {
      const secrets = await tx.twoFactor.deleteMany({ where: { userId } });
      const passkeys = await tx.passkey.deleteMany({ where: { userId } });
      const taken = await tx.verification.deleteMany({
        where: { identifier, value: userId, expiresAt: { gt: new Date() } },
      });
      if (taken.count !== 1) throw new RecoveryRefusedError();
      const claimed = await tx.user.updateManyAndReturn({
        where: {
          id: userId,
          role: "ADMIN",
          banned: false,
          twoFactorEnabled: true,
        },
        data: { twoFactorEnabled: false },
        select: { id: true, email: true, name: true },
      });
      const user = claimed.at(0);
      if (!user) throw new RecoveryRefusedError();
      if (!(await passwordUnchanged(tx, userId, passwordVersionOf(token)))) {
        throw new RecoveryRefusedError();
      }
      const tokens = await tx.verification.deleteMany({
        where: {
          OR: [
            { value: userId },
            { identifier: { in: emailOtpVerificationIdentifiers(user.email) } },
          ],
        },
      });
      const { revoked, ended } = await revokeAllUserSessions(tx, userId);
      const notices = await stageResetNotices(tx, user, ip);
      await recordOpsAction(
        tx,
        auditRow(userId, "completed", {
          before: { twoFactorEnabled: true },
          after: {
            twoFactorEnabled: false,
            secretsRemoved: secrets.count,
            passkeysRemoved: passkeys.count,
            tokensRemoved: tokens.count + taken.count,
            sessionsRevoked: revoked,
            passwordRotated: false,
            ip,
          },
        }),
      );
      return { user, ended, notices };
    });
  } catch (error) {
    if (error instanceof RecoveryRefusedError) return null;
    throw error;
  }
}

/** The account's own notice and one to every other active administrator, saved with the reset. */
async function stageResetNotices(
  tx: Tx,
  user: RecoveringAdmin,
  ip: string | null,
): Promise<StagedNotificationBundle> {
  // Loaded on use: the email senders reach this config through the session helpers.
  const [{ stageSecurityEvent }, { stageAdminsSecurityNoticeEmail }] =
    await Promise.all([
      import("@/lib/auth/stage-security-event"),
      import("@/lib/email/senders/security"),
    ]);
  const others = await tx.user.findMany({
    where: { role: "ADMIN", banned: false, id: { not: user.id } },
    select: { id: true },
  });
  const own = await stageSecurityEvent(tx, user.id, {
    kind: "two-factor-reset-by-email-link",
    ip,
  });
  const toAdmins = await stageAdminsSecurityNoticeEmail(tx, {
    subjectUserId: user.id,
    adminIds: others.map((o) => o.id),
    event: {
      kind: "admin-two-factor-reset-by-email-link",
      adminEmail: user.email,
      ip,
    },
    occurredAt: new Date(),
  });
  return {
    ...own,
    emails: [
      ...(own.emails ?? []),
      {
        list: toAdmins,
        emailType: "SECURITY_EVENT",
        budgetMs: EMAIL_BUDGET_MS.AUTH,
      },
    ],
  };
}

export const twoFactorRecovery = {
  id: "two-factor-recovery",
  endpoints: {
    requestTwoFactorRecovery: createAuthEndpoint(
      TWO_FACTOR_RECOVERY_REQUEST_PATH,
      { method: "POST" },
      async (ctx) => {
        const cookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE);
        const identifier = await ctx.getSignedCookie(
          cookie.name,
          ctx.context.secret,
        );
        const challenge = identifier
          ? await ctx.context.internalAdapter.findVerificationValue(identifier)
          : null;
        if (
          !challenge ||
          new Date(challenge.expiresAt).getTime() <= Date.now()
        ) {
          throw new APIError("UNAUTHORIZED", {
            code: "INVALID_TWO_FACTOR_COOKIE",
            message: "Sign in again to start a new verification.",
          });
        }
        const userId = challenge.value;
        const { applyRateLimit, twoFactorRecoveryLimiter } =
          await import("@/lib/rate-limit");
        if (!(await applyRateLimit(twoFactorRecoveryLimiter, userId))) {
          const ip = clientIp(ctx.headers);
          const adapter = ctx.context.internalAdapter;
          const mint: MintLink = (token, expiresAt) =>
            adapter.createVerificationValue({
              identifier: `${IDENTIFIER_PREFIX}${token}`,
              value: userId,
              expiresAt,
            });
          void scheduleAfter(
            () => startRecovery(userId, ip, mint),
            "auth:2fa-recovery",
          );
        }
        return ctx.json({ status: true });
      },
    ),
    confirmTwoFactorRecovery: createAuthEndpoint(
      TWO_FACTOR_RECOVERY_CONFIRM_PATH,
      { method: "POST", body: recoveryConfirmBodySchema },
      async (ctx) => {
        const ip = clientIp(ctx.headers);
        const reset = await resetSecondFactor(ctx.body.token, ip);
        if (!reset) throw invalidLink();
        await stampSessionEnds(reset.ended);
        void flushNotificationsAfter(reset.notices, "auth:2fa-recovery-used");
        void scheduleAfter(
          () =>
            postOpsChat(
              `:rotating_light: 2FA for ${reset.user.email} was reset by email link ${where(ip)}. They must enrol again at their next sign-in.`,
            ),
          "auth:2fa-recovery-used",
        );
        return ctx.json({ status: true });
      },
    ),
  },
} satisfies BetterAuthPlugin;
