/**
 * An ADMIN who lost their authenticator and backup codes asks, at the live
 * sign-in prompt (password already proven), for a one-time emailed link that
 * removes their second factor; using the link ends every session and keeps the
 * password. Every other account gets the same answer and nothing is sent.
 */
import { randomBytes } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import prisma from "@/lib/prisma";
import { scheduleAfter } from "@/lib/api/after-safe";
import { postOpsChat } from "@/lib/observability/ops-chat";
import { stampedClientIp } from "@/lib/request-ip";
import { sendSecurityEventEmail } from "@/lib/auth/security-email";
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
  const token = randomBytes(32).toString("base64url");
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

/** In one transaction: clears every second factor, pending token and session; the password stays. */
async function resetSecondFactor(
  userId: string,
  ip: string | null,
): Promise<{ user: RecoveringAdmin; ended: EndedSessions[] } | null> {
  return prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, twoFactorEnabled: true },
    });
    const claimed = await tx.user.updateMany({
      where: {
        id: userId,
        role: "ADMIN",
        banned: false,
        // Decided again here: a password change after the request may not have deleted the link.
        accounts: {
          some: {
            providerId: "credential",
            updatedAt: { lte: new Date(Date.now() - PASSWORD_CHANGE_HOLD_MS) },
          },
        },
      },
      data: { twoFactorEnabled: false },
    });
    if (!user || claimed.count !== 1) return null;
    const secrets = await tx.twoFactor.deleteMany({ where: { userId } });
    const passkeys = await tx.passkey.deleteMany({ where: { userId } });
    const tokens = await tx.verification.deleteMany({
      where: { value: userId },
    });
    const { revoked, ended } = await revokeAllUserSessions(tx, userId);
    await recordOpsAction(
      tx,
      auditRow(userId, "completed", {
        before: { twoFactorEnabled: user.twoFactorEnabled === true },
        after: {
          twoFactorEnabled: false,
          secretsRemoved: secrets.count,
          passkeysRemoved: passkeys.count,
          tokensRemoved: tokens.count,
          sessionsRevoked: revoked,
          passwordRotated: false,
          ip,
        },
      }),
    );
    return { user, ended };
  });
}

async function announceReset(
  user: RecoveringAdmin,
  ip: string | null,
): Promise<void> {
  const others = await prisma.user.findMany({
    where: { role: "ADMIN", banned: false, id: { not: user.id } },
    select: { id: true },
  });
  const { sendAdminsSecurityNoticeEmail } = await import("@/lib/email");
  await Promise.all([
    sendSecurityEventEmail(user, {
      kind: "two-factor-reset-by-email-link",
      ip,
    }),
    postOpsChat(
      `:rotating_light: 2FA for ${user.email} was reset by email link ${where(ip)}. They must enrol again at their next sign-in.`,
    ),
    others.length > 0
      ? sendAdminsSecurityNoticeEmail({
          subjectUserId: user.id,
          adminIds: others.map((o) => o.id),
          event: {
            kind: "admin-two-factor-reset-by-email-link",
            adminEmail: user.email,
            ip,
          },
          occurredAt: new Date(),
        })
      : undefined,
  ]);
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
        const consumed =
          await ctx.context.internalAdapter.consumeVerificationValue(
            `${IDENTIFIER_PREFIX}${ctx.body.token}`,
          );
        if (!consumed) throw invalidLink();
        const ip = clientIp(ctx.headers);
        const reset = await resetSecondFactor(consumed.value, ip);
        if (!reset) throw invalidLink();
        await stampSessionEnds(reset.ended);
        void scheduleAfter(
          () => announceReset(reset.user, ip),
          "auth:2fa-recovery-used",
        );
        return ctx.json({ status: true });
      },
    ),
  },
} satisfies BetterAuthPlugin;
