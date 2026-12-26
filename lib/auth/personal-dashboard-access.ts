/**
 * Server-side guard for the personal dashboard trees. `middleware.ts` only
 * checks that a session cookie is present, so every server page under
 * `/dashboard/learner/[id]` or `/dashboard/expert/[id]` that reads by the URL
 * id calls this first, and so do their layouts: the owner passes, an ADMIN or
 * STAFF passes for an hour after giving a recorded reason, anyone else is
 * redirected before any read runs.
 *
 * A page guard, not a route guard: it `redirect()`s and never returns a
 * `NextResponse`.
 */

import { Prisma } from "@prisma/client";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { getSession } from "@/lib/auth-server";
import {
  DASHBOARD_VIEW_WINDOW_MS,
  dashboardReasonHref,
  VIEW_DASHBOARD_ACTION,
  type DashboardKind,
} from "@/lib/dashboard/dashboard-view";
import prisma from "@/lib/prisma";
import { renderMemo } from "@/lib/render-memo";
import { isId } from "@/schemas/common/id";

export type PersonalProfileKind = DashboardKind;

export interface PersonalProfileAccess {
  userId: string;
  /** True when an ADMIN or STAFF is inspecting a profile they do not own. */
  isInspecting: boolean;
  /** When an operator's recorded view ends; absent for the owner. */
  viewEndsAt?: Date;
}

const PROFILE_TABLE: Record<PersonalProfileKind, Prisma.Sql> = {
  expert: Prisma.sql`"ExpertProfile"`,
  learner: Prisma.sql`"LearnerProfile"`,
};

/**
 * Whose dashboard this is and when this operator last recorded a reason for
 * opening it, in one statement per render; null when no such profile exists.
 */
export const readOperatorView = renderMemo(async function readOperatorView(
  kind: PersonalProfileKind,
  profileId: string,
  operatorId: string,
): Promise<{ ownerUserId: string; viewedAt: Date | null } | null> {
  if (!isId(profileId)) return null;
  const [row] = await prisma.$queryRaw<
    { ownerUserId: string; viewedAt: Date | null }[]
  >`
    SELECT p."userId" AS "ownerUserId", (
      SELECT max(l."createdAt")
      FROM "OpsActionLog" l
      WHERE l."targetKind" = 'User'
        AND l."targetId" = p."userId"::text
        AND l."actorUserId" = ${operatorId}::uuid
        AND l."action" = ${VIEW_DASHBOARD_ACTION}
        AND l."after"->>'facet' = ${kind}
    ) AS "viewedAt"
    FROM ${PROFILE_TABLE[kind]} p
    WHERE p."id" = ${profileId}::uuid`;
  return row ?? null;
});

/**
 * Assert the session user may view this personal dashboard profile.
 *
 * Call it FIRST in any server component under `/dashboard/learner/[id]` or
 * `/dashboard/expert/[id]` that reads data keyed on the URL id — before
 * the prefetch, so an unauthorized request never reaches the query.
 */
export async function requirePersonalProfileAccess(
  kind: PersonalProfileKind,
  profileId: string,
): Promise<PersonalProfileAccess> {
  const session = await getSession();
  if (!session?.user?.id) redirect("/auth/signin");

  // The session user is the live row (the session cookie cache is off), so
  // role, ban state and profile ids need no second read.
  if (session.user.banned === true) redirect("/auth/signin");

  const { id: userId, role, learnerProfileId, expertProfileId } = session.user;
  const owned = kind === "learner" ? learnerProfileId : expertProfileId;

  if (owned === profileId) {
    return { userId, isInspecting: false };
  }
  if (isBackofficeRole(role)) {
    const view = await readOperatorView(kind, profileId, userId);
    if (!view) notFound();
    const viewEndsAt = view.viewedAt
      ? new Date(view.viewedAt.getTime() + DASHBOARD_VIEW_WINDOW_MS)
      : null;
    if (viewEndsAt && viewEndsAt.getTime() > Date.now()) {
      return { userId, isInspecting: true, viewEndsAt };
    }
    redirect(
      dashboardReasonHref({
        role,
        ownerUserId: view.ownerUserId,
        kind,
        profileId,
        // Stamped by the middleware, never taken from the client.
        askedFor: (await headers()).get("x-pathname"),
      }),
    );
  }

  // Back to the capability router rather than guessing which dashboard they
  // belong on — a user may hold both profiles, or neither.
  redirect("/dashboard");
}

/** Whether the signed-in viewer owns this profile; never redirects, for page metadata. */
export async function viewerOwnsPersonalProfile(
  kind: PersonalProfileKind,
  profileId: string,
): Promise<boolean> {
  const session = await getSession();
  if (!session?.user?.id || session.user.banned === true) return false;
  const owned =
    kind === "learner"
      ? session.user.learnerProfileId
      : session.user.expertProfileId;
  return Boolean(owned) && owned === profileId;
}
