import { redirect } from "next/navigation";
import { headers } from "next/headers";
import type { PlatformRole } from "@prisma/client";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { needsOperatorTwoFactor } from "@/lib/auth/qa-accounts";
import { lookupSession } from "@/lib/auth-session-lookup";
import { SessionLookupFailedError } from "@/lib/auth/session-lookup-error";
import prisma from "@/lib/prisma";
import { setSentryIdentityFromSession } from "@/lib/observability/identity";
import { ensureOrgWorkspaceProfile } from "@/lib/profiles/ensure-org-workspace-profile";
import {
  canAddConsultantIdentity,
  isFullyOnboarded,
} from "@/utils/onboarding-shared";
import { canUseOnboardingGate } from "@/utils/onboarding-completion";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import {
  backofficeLandingHref,
  can,
  isBackofficeTree,
  resolveBackofficeCapability,
} from "@/lib/backoffice/capability";

/** The onboarding interstitial for invitees and org members. */
const GATE_PATH = "/onboarding/gate";

/**
 * Redirect to the stale-session cleanup route, which clears cookies and then
 * redirects to /auth/signin while preserving the intended destination.
 */
async function redirectWithCookieCleanup(): Promise<never> {
  const current = (await headers()).get("x-pathname");
  const safe = safeSameOriginPath(current);
  const selfLoop =
    !safe ||
    safe.startsWith("/auth/") ||
    safe.startsWith("/api/auth/clear-stale-session");
  if (selfLoop) redirect("/api/auth/clear-stale-session");
  redirect(
    `/api/auth/clear-stale-session?callbackUrl=${encodeURIComponent(safe as string)}`,
  );
}

type GuardOptions = { allowUnenrolledOperator?: boolean };

async function resolveGuardSession({
  allowUnenrolledOperator = false,
}: GuardOptions = {}) {
  const lookup = await lookupSession();
  if (lookup.kind === "failed")
    throw new SessionLookupFailedError(lookup.cause);
  if (lookup.kind === "none") {
    await redirectWithCookieCleanup();
    throw new SessionLookupFailedError(
      new Error("stale-session cleanup did not redirect"),
    );
  }
  if (!allowUnenrolledOperator && needsOperatorTwoFactor(lookup.session.user)) {
    redirect(TWO_FACTOR_SETUP_PATH);
  }
  setSentryIdentityFromSession(lookup.session);
  return lookup.session;
}

/**
 * Require an authenticated session. Redirects to sign-in if no session.
 */
export async function requireAuth() {
  const session = await resolveGuardSession();
  if (session.user.banned === true) {
    await redirectWithCookieCleanup();
  }
  return session;
}

type GateUser = { id: string; email: string; emailVerified?: boolean | null };

/** Org members and pending invitees finish at the gate; everyone else in the wizard. */
async function onboardingRedirectTarget(
  user: GateUser,
  extraParams?: Record<string, string>,
): Promise<string> {
  const params = new URLSearchParams(extraParams);
  const safe = safeSameOriginPath((await headers()).get("x-pathname"));
  if (safe && !safe.startsWith("/form/onboarding")) {
    params.set("callbackUrl", safe);
  }
  const base =
    !extraParams && (await gateEligible(user)) ? GATE_PATH : "/form/onboarding";
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

/**
 * Require an authenticated AND fully onboarded user.
 */
export async function requireOnboarded(options: GuardOptions = {}) {
  const session = await resolveGuardSession(options);
  if (session.user.banned === true) {
    await redirectWithCookieCleanup();
  }
  // Operators are provisioned by the back office; the consumer wizard refuses them.
  if (isBackofficeRole(session.user.role)) return session;
  if (!session.user.onboardingCompleted) {
    redirect(await onboardingRedirectTarget(session.user));
  }
  if (!isFullyOnboarded(session.user)) {
    redirect(
      await onboardingRedirectTarget(session.user, {
        error: "missing_profile",
      }),
    );
  }
  if (
    session.user.role === "ORG_OPERATOR" &&
    !session.user.orgWorkspaceProfileId
  ) {
    const id = await ensureOrgWorkspaceProfile(prisma, session.user.id);
    return {
      ...session,
      user: { ...session.user, orgWorkspaceProfileId: id },
    };
  }
  return session;
}

/**
 * Require an onboarded user whose `PlatformRole` is in the allowed set.
 */
export async function requireUserRole(
  allowed: PlatformRole | PlatformRole[],
  options: GuardOptions = {},
) {
  const session = await requireOnboarded(options);
  const roles = Array.isArray(allowed) ? allowed : [allowed];
  if (
    !session.user.role ||
    !roles.includes(session.user.role as PlatformRole)
  ) {
    redirect("/dashboard");
  }
  return session;
}

/** The one page an operator without enrolled 2FA may open. */
export const TWO_FACTOR_SETUP_PATH = "/auth/two-factor/setup";

/**
 * Require an onboarded STAFF/ADMIN with an enrolled second factor.
 */
export async function requireOperator() {
  const session = await requireUserRole(["ADMIN", "STAFF"]);
  if (needsOperatorTwoFactor(session.user)) redirect(TWO_FACTOR_SETUP_PATH);
  return session;
}

/**
 * The enrolment page's guard: an operator who has NOT enrolled yet.
 */
export async function requireOperatorAwaitingTwoFactor() {
  const session = await requireUserRole(["ADMIN", "STAFF"], {
    allowUnenrolledOperator: true,
  });
  if (!needsOperatorTwoFactor(session.user)) redirect("/dashboard");
  return session;
}

/**
 * Require back-office access in one tree: to one surface, or, for a page of
 * tabs, to whatever its own gate admits from the surfaces the viewer holds.
 */
export async function requireBackofficePage(
  gate:
    | BackofficeSurface
    | ((holds: (surface: BackofficeSurface) => boolean) => boolean),
  tree: string,
) {
  const session = await requireOperator();
  const cap = isBackofficeTree(tree)
    ? resolveBackofficeCapability(session.user.role, tree)
    : null;
  if (!cap) redirect("/dashboard");
  const holds = (surface: BackofficeSurface) => can(cap, surface);
  const admitted = typeof gate === "string" ? holds(gate) : gate(holds);
  if (!admitted) redirect(backofficeLandingHref(cap));
  return { session, cap };
}

/**
 * Require that onboarding is NOT fully completed (for the onboarding page).
 * Org members are sent to the gate: they never run the B2C wizard.
 */
export async function requireNotOnboarded() {
  const session = await resolveGuardSession();
  if (isBackofficeRole(session.user.role)) redirect("/dashboard");
  if (!session.user.onboardingCompleted && (await gateEligible(session.user))) {
    redirect(await gateRedirectFromWizard());
  }
  if (isFullyOnboarded(session.user)) {
    const current = (await headers()).get("x-pathname") ?? "";
    const query = current.includes("?")
      ? current.slice(current.indexOf("?"))
      : "";
    const wantsAdd =
      new URLSearchParams(query).get("add") === "EXPERT" &&
      canAddConsultantIdentity(session.user);
    if (!wantsAdd) redirect("/dashboard");
  }
  return session;
}

function gateEligible(user: GateUser): Promise<boolean> {
  return canUseOnboardingGate(prisma, {
    id: user.id,
    email: user.email,
    emailVerified: user.emailVerified === true,
  });
}

/** The wizard URL's `callbackUrl`, carried over to the gate. */
async function gateRedirectFromWizard(): Promise<string> {
  const current = (await headers()).get("x-pathname") ?? "";
  const query = current.includes("?")
    ? current.slice(current.indexOf("?"))
    : "";
  const callback = safeSameOriginPath(
    new URLSearchParams(query).get("callbackUrl"),
  );
  return callback
    ? `${GATE_PATH}?callbackUrl=${encodeURIComponent(callback)}`
    : GATE_PATH;
}
