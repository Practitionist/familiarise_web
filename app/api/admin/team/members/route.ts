import { z } from "zod";
import { NextResponse, type NextRequest } from "next/server";

import prisma from "@/lib/prisma";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { applyRateLimit, staffCreateLimiter } from "@/lib/rate-limit";
import { BACKOFFICE_ROLES } from "@/lib/auth/operator-role";
import {
  createBackofficeUser,
  sendOperatorSetupLink,
} from "@/lib/auth/operators";
import { istDateKey, istDayStart } from "@/lib/compliance/ist-period";
import { reportSentryError } from "@/lib/observability/report";
import { CASE_OPEN_WHERE } from "@/lib/support/inbox-query";

/**
 * POST /api/admin/team/members — add a STAFF or ADMIN account.
 *
 * ADMIN-only (`users.moderate`): minting a privileged account is the same
 * class of act as taking one away. The account is created with a random
 * password and the person gets a set-password email (lib/auth/operators.ts).
 * They sign in with that password, enrol TOTP, and give their own consent.
 *
 * Gateway mode: `auth.api.createUser` cannot join a transaction, so the
 * audit row is written after the call, SUCCEEDED or FAILED either way.
 */
export const POST = withOpsAction(
  "users.moderate",
  "team.member.create",
  {
    email: z.string().trim().toLowerCase().email().max(320),
    name: z.string().trim().min(1).max(200),
    role: z.enum(BACKOFFICE_ROLES),
  },
  {
    mode: "gateway",
    target: ({ body }) => ({ kind: "User", id: body.email }),
    run: async ({ body, actor }) => {
      // The per-admin budget the invitation door had, kept for this door.
      if (await applyRateLimit(staffCreateLimiter, actor.userId)) {
        throw new OpsRefusal(
          "RATE_LIMITED",
          "Too many accounts created in the last hour. Wait and try again.",
          429,
        );
      }

      const operator = await createBackofficeUser(body);

      // The account exists either way; a lost email is recovered with
      // "Forgot password", so it does not fail the request.
      let setupLinkSent = true;
      try {
        await sendOperatorSetupLink(operator.email);
      } catch (error) {
        setupLinkSent = false;
        reportSentryError(error, {
          subsystem: "admin",
          op: "team.member.create:setup-link",
          expected: true,
        });
      }

      return {
        target: { kind: "User", id: operator.userId },
        correlationId: `user:${operator.userId}`,
        after: { email: operator.email, role: operator.role, setupLinkSent },
        status: 201,
        response: {
          userId: operator.userId,
          email: operator.email,
          role: operator.role,
          setupLinkSent,
        },
      };
    },
  },
  { stepUp: true },
);

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTION_WINDOW_DAYS = 7;

/** The India day the roster's action counts start from, and its first instant. */
function actionWindow(now: Date): { day: string; start: Date } {
  const start = istDayStart(
    new Date(now.getTime() - ACTION_WINDOW_DAYS * DAY_MS),
  );
  return { day: istDateKey(start), start };
}

const countByKey = (
  rows: { key: string | null; count: number }[],
): Map<string, number> =>
  new Map(rows.flatMap((row) => (row.key ? [[row.key, row.count]] : [])));

/**
 * GET /api/admin/team/members — the operator roster for the Team page.
 *
 * Hand-written rather than `withOpsAction`: a page load has no body and no
 * reason, and an audit row per render would bury the real ones.
 */
export async function GET(_req: NextRequest) {
  const auth = await requireBackofficeSurface("team.read");
  if (auth.error) return auth.error;

  const operators = await prisma.user.findMany({
    where: { role: { in: [...BACKOFFICE_ROLES] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      banned: true,
      twoFactorEnabled: true,
      createdAt: true,
    },
  });
  const window = actionWindow(new Date());
  if (operators.length === 0) {
    return NextResponse.json({ members: [], actionsSince: window.day });
  }
  const ids = operators.map((o) => o.id);
  // The audit log shows staff their own rows only, so a staff viewer is
  // counted their own actions and nobody else's.
  const viewer = auth.session.user;
  const countedActors = viewer.role === "ADMIN" ? ids : [viewer.id];

  // One grouped read per figure, never one per member. Session `updatedAt`
  // moves on BetterAuth's daily refresh, so it is "last seen around".
  const [latest, openCases, actions] = await Promise.all([
    prisma.session.groupBy({
      by: ["userId"],
      where: { userId: { in: ids } },
      _max: { updatedAt: true },
    }),
    prisma.supportCase.groupBy({
      by: ["assignedToId"],
      where: { ...CASE_OPEN_WHERE, assignedToId: { in: ids } },
      _count: { _all: true },
    }),
    prisma.opsActionLog.groupBy({
      by: ["actorUserId"],
      where: {
        actorUserId: { in: countedActors },
        createdAt: { gte: window.start },
      },
      _count: { _all: true },
    }),
  ]);
  const lastActive = new Map<string, string>();
  for (const row of latest) {
    if (row._max.updatedAt) {
      lastActive.set(row.userId, row._max.updatedAt.toISOString());
    }
  }
  const openCasesOf = countByKey(
    openCases.map((row) => ({ key: row.assignedToId, count: row._count._all })),
  );
  const actionsOf = countByKey(
    actions.map((row) => ({ key: row.actorUserId, count: row._count._all })),
  );

  return NextResponse.json({
    members: operators.map((operator) => ({
      ...operator,
      twoFactorEnabled: operator.twoFactorEnabled === true,
      lastActiveAt: lastActive.get(operator.id) ?? null,
      openCases: openCasesOf.get(operator.id) ?? 0,
      // Null for a member whose actions this viewer may not read.
      recentActions: countedActors.includes(operator.id)
        ? (actionsOf.get(operator.id) ?? 0)
        : null,
    })),
    actionsSince: window.day,
  });
}
