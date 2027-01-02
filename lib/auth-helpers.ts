import { lookupSession } from "@/lib/auth-session-lookup";
import { headers } from "next/headers.js";
import { NextResponse } from "next/server.js";
import { sessionLookupFailedResponse } from "@/lib/auth/session-lookup-error";
import { EXPECTED_USER_HEADER } from "@/lib/auth/identity-header";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { needsOperatorTwoFactor } from "@/lib/auth/qa-accounts";
import { reportSentryError } from "@/lib/observability/report";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import {
  setSentryIdentityFromSession,
  setSentryOrgContext,
} from "@/lib/observability/identity";
import type { Session } from "@/lib/auth";
import type { EventType } from "@/utils/scheduling-engine/types";
import prisma from "@/lib/prisma";
import { renderMemo } from "@/lib/render-memo";
import { Prisma } from "@prisma/client";
import type {
  FundingSource,
  Organization,
  OrgMembership,
  OrgStatus,
  PlatformRole,
} from "@prisma/client";
import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "@/lib/auth/backoffice-permissions";
import {
  hasAnyOrgPermission,
  type OrgSurface,
} from "@/lib/auth/org-permissions";
import { isNamedExpertOfPlan } from "@/lib/enterprise/membership-guards";

const SESSION_LOOKUP_REPORT_WINDOW_MS = 60 * 60 * 1000;

type ApiAuthResult =
  | { session: Session; error?: never }
  | { session?: never; error: NextResponse };

type ApiAuthOptions = {
  /**
   * Money and IAM writes: refuse with 409 `IDENTITY_CHANGED` when the page
   * that sent the request was rendered for a different user than the cookie
   * now carries (another tab signed in as someone else).
   */
  expectUser?: boolean;
  /**
   * Doors that create or pay for a booking or purchase: refuse with 403
   * `ONBOARDING_REQUIRED` until the person has given their date of birth and consent.
   */
  onboarded?: boolean;
};

/**
 * Requires API authentication and returns the session or an error response.
 * Enforces the 2FA precondition for operators.
 */
export async function requireApiAuth({
  expectUser = false,
  onboarded = false,
}: ApiAuthOptions = {}): Promise<ApiAuthResult> {
  const auth = await requireApiSession();
  if (auth.error) return auth;
  const refused = twoFactorPrecondition(auth.session);
  if (refused) return { error: refused };
  if (expectUser) {
    const changed = await identityChanged(auth.session.user.id);
    if (changed) return { error: changed };
  }
  if (onboarded) {
    const unfinished = onboardingPrecondition(auth.session);
    if (unfinished) return { error: unfinished };
  }
  return auth;
}

/** Back-office accounts never run onboarding, so they pass, as in `requireOnboarded`. */
function onboardingPrecondition(session: Session): NextResponse | null {
  const { onboardingCompleted, role } = session.user;
  if (onboardingCompleted === true || isBackofficeRole(role)) return null;
  return NextResponse.json(
    {
      error: "Finish setting up your account first, then try again.",
      code: "ONBOARDING_REQUIRED",
    },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

/** 409 when the caller named an expected user and the session is someone else. */
async function identityChanged(
  sessionUserId: string,
): Promise<NextResponse | null> {
  const expected = (await headers()).get(EXPECTED_USER_HEADER);
  if (!expected || expected === sessionUserId) return null;
  return NextResponse.json(
    {
      error:
        "You signed in as a different account in another tab. Reload to continue.",
      code: "IDENTITY_CHANGED",
    },
    { status: 409, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * {@link requireApiAuth} without the operator 2FA precondition: the session
 * exists and is not banned, nothing more.
 */
export async function requireApiSession(): Promise<ApiAuthResult> {
  const lookup = await lookupSession();
  if (lookup.kind === "failed") {
    // A database outage fails every authenticated request: one report per window.
    captureThrottled(
      "auth:session-lookup-failed",
      lookup.cause,
      {
        subsystem: "auth",
        op: "requireApiAuth",
        expected: true,
        level: "warning",
      },
      SESSION_LOOKUP_REPORT_WINDOW_MS,
    );
    return { error: sessionLookupFailedResponse() };
  }
  if (lookup.kind === "none") {
    return {
      error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  const { session } = lookup;
  setSentryIdentityFromSession(session);
  if (session.user.banned === true) {
    return {
      error: NextResponse.json({ error: "Account suspended" }, { status: 403 }),
    };
  }
  return { session };
}

function twoFactorPrecondition(session: Session): NextResponse | null {
  if (!needsOperatorTwoFactor(session.user)) return null;
  return NextResponse.json(
    {
      error: "Set up two-factor authentication before using the back office.",
      code: "TWO_FACTOR_REQUIRED",
    },
    {
      status: 428,
      headers: { "X-Auth-Action": "enroll-2fa" },
    },
  );
}

/** Checks if the user has privileged access (ADMIN or STAFF role). */
export function isPrivileged(role: string | undefined | null): boolean {
  return role === "ADMIN" || role === "STAFF";
}

async function requireRoleGate(
  predicate: (role: PlatformRole | undefined) => boolean,
  message: string,
  { expectUser = false }: ApiAuthOptions = {},
  code?: string,
): Promise<ApiAuthResult> {
  const auth = await requireApiAuth();
  if (auth.error) return { error: auth.error };
  if (!predicate(auth.session.user.role as PlatformRole | undefined)) {
    return { error: forbiddenResponse(message, code) };
  }
  const changed = expectUser && (await identityChanged(auth.session.user.id));
  if (changed) return { error: changed };
  return { session: auth.session };
}

/** The 403 sentence for a role that cannot open a back-office surface. */
export const BACKOFFICE_FORBIDDEN_MESSAGE =
  "Your role can't open this part of the back office.";

/** Surface-scoped back-office auth. */
export async function requireBackofficeSurface(
  surface: BackofficeSurface,
  options: ApiAuthOptions = {},
): Promise<ApiAuthResult> {
  return requireRoleGate(
    (role) => !!role && hasBackofficePermission(role, surface),
    BACKOFFICE_FORBIDDEN_MESSAGE,
    options,
    "FORBIDDEN",
  );
}

/** Checks if the session user owns a resource based on their profile ID. */
export function checkOwnership(
  session: Session,
  resourceOwnerId: string | null | undefined,
  profileType: "expert" | "learner" | "staff" | "admin",
): boolean {
  if (!resourceOwnerId) return false;

  const profileKeyMap = {
    expert: "expertProfileId",
    learner: "learnerProfileId",
    staff: "staffProfileId",
    admin: "adminProfileId",
  } as const;

  return session.user[profileKeyMap[profileType]] === resourceOwnerId;
}

/** Creates a standardized 403 Forbidden response; `code` is added when given. */
export function forbiddenResponse(
  message = "Forbidden",
  code?: string,
): NextResponse {
  return NextResponse.json(
    code ? { error: message, code } : { error: message },
    { status: 403 },
  );
}

async function hasOrgEventAccess(
  userId: string,
  organizationId: string | null | undefined,
): Promise<boolean> {
  if (!organizationId) return false;
  const member = await prisma.orgMembership.findUnique({
    where: { userId_organizationId: { userId, organizationId } },
    select: {
      status: true,
      role: true,
      organization: { select: { status: true } },
    },
  });
  if (member?.status !== "ACTIVE") return false;
  if (member.organization.status === "DEACTIVATED") return false;
  return hasAnyOrgPermission(member, [
    "catalog.manage",
    "appointments.actForOrg.reschedule",
  ]);
}

async function authorizeOneToOneEvent(
  userId: string,
  expertProfileId: string | undefined,
  learnerProfileId: string | undefined,
  eventType: "consultation" | "mentorship",
  eventId: string,
): Promise<boolean> {
  const row =
    eventType === "consultation"
      ? await prisma.consultation.findUnique({
          where: { id: eventId },
          select: {
            requestedById: true,
            consultationPlan: {
              select: { expertProfileId: true, organizationId: true },
            },
          },
        })
      : await prisma.mentorship.findUnique({
          where: { id: eventId },
          select: {
            requestedById: true,
            mentorshipPlan: {
              select: { expertProfileId: true, organizationId: true },
            },
          },
        });
  if (!row) return false;

  const plan =
    "consultationPlan" in row ? row.consultationPlan : row.mentorshipPlan;
  return (
    (Boolean(learnerProfileId) && learnerProfileId === row.requestedById) ||
    (await isNamedExpertOfPlan(prisma, plan, expertProfileId)) ||
    (await hasOrgEventAccess(userId, plan.organizationId))
  );
}

async function authorizeGroupEvent(
  userId: string,
  expertProfileId: string | undefined,
  isReadOnly: boolean,
  eventType: "webinar" | "class",
  eventId: string,
): Promise<boolean> {
  const row =
    eventType === "webinar"
      ? await prisma.webinar.findUnique({
          where: { id: eventId },
          select: {
            webinarPlan: {
              select: {
                id: true,
                expertProfileId: true,
                organizationId: true,
              },
            },
          },
        })
      : await prisma.class.findUnique({
          where: { id: eventId },
          select: {
            classPlan: {
              select: {
                id: true,
                expertProfileId: true,
                organizationId: true,
              },
            },
          },
        });
  if (!row) return false;

  const plan = "webinarPlan" in row ? row.webinarPlan : row.classPlan;
  if (
    (await isNamedExpertOfPlan(prisma, plan, expertProfileId)) ||
    (await hasOrgEventAccess(userId, plan.organizationId))
  ) {
    return true;
  }

  if (!isReadOnly || !expertProfileId) return false;
  const collab = await prisma.collaborator.findFirst({
    where: {
      ...(eventType === "webinar"
        ? { webinarPlanId: plan.id }
        : { classPlanId: plan.id }),
      expertProfileId,
      status: "ACCEPTED",
    },
  });
  return Boolean(collab);
}

/**
 * Authorize access to an event (consultation/subscription/webinar/class).
 * Mutating methods require primary plan owner or authorized org admin; accepted
 * collaborators are permitted on read-only GET requests only.
 */
export async function authorizeEventAccess(
  session: Session,
  eventType: EventType,
  eventId: string,
  method: string,
): Promise<NextResponse | null> {
  if (isPrivileged(session.user.role)) return null;

  const isAuthorized =
    eventType === "consultation" || eventType === "mentorship"
      ? await authorizeOneToOneEvent(
          session.user.id,
          session.user.expertProfileId,
          session.user.learnerProfileId,
          eventType,
          eventId,
        )
      : await authorizeGroupEvent(
          session.user.id,
          session.user.expertProfileId,
          method.toUpperCase() === "GET",
          eventType,
          eventId,
        );

  return isAuthorized
    ? null
    : forbiddenResponse("You are not authorized to access this event");
}

export type OrgAccessGrant = {
  session: Session;
  member: OrgMembership;
  org: Organization;
};

export type OrgCapabilityGate = {
  permission?: OrgSurface | readonly OrgSurface[];
  canSponsor?: true;
  canHost?: true;
  fundingSource?: FundingSource;
  requireActive?: true;
  allowSuspended?: true;
  /** The caller only reads. A platform ADMIN passes (as an OWNER stub) only on these gates. */
  readOnly?: true;
  /** Money/IAM writes: 409 when the page was rendered for another user. */
  expectUser?: true;
  /** Paying for the organisation: 403 `ONBOARDING_REQUIRED` until the person finishes onboarding. */
  onboarded?: true;
};

// The org layout and its page each gate on requireOrgAccess; these reads
// resolve once per render and stay uncached in route handlers.
const findOrganizationWithBilling = renderMemo((organizationId: string) =>
  prisma.organization.findUnique({
    where: { id: organizationId },
    include: {
      billingAccount: {
        select: { id: true, fundingSource: true },
      },
    },
    relationLoadStrategy: "join",
  }),
);

const findMembership = renderMemo((userId: string, organizationId: string) =>
  prisma.orgMembership.findUnique({
    where: { userId_organizationId: { userId, organizationId } },
  }),
);

async function fetchOrganizationWithBilling(organizationId: string) {
  try {
    const org = await findOrganizationWithBilling(organizationId);
    if (!org) {
      return {
        error: NextResponse.json(
          { error: "Organization not found" },
          { status: 404 },
        ),
      };
    }
    return { org };
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2022"
    ) {
      reportSentryError(error, {
        subsystem: "auth",
        op: "requireOrgAccess.schema-drift",
        expected: true,
      });
      return {
        error: NextResponse.json(
          { error: "Service temporarily unavailable — retry shortly" },
          { status: 503, headers: { "Retry-After": "2" } },
        ),
      };
    }
    throw error;
  }
}

/** The answer to a write that only an active organisation may make. */
export const orgNotActiveResponse = (status: OrgStatus): NextResponse =>
  NextResponse.json(
    {
      error: "ORG_NOT_VERIFIED",
      message:
        "This action is paused until a platform admin verifies your organization.",
      status,
    },
    { status: 409 },
  );

function checkOrgCapabilityGates(
  org: Organization & {
    billingAccount: { id: string; fundingSource: FundingSource } | null;
  },
  opts: OrgCapabilityGate,
): NextResponse | null {
  if (org.status === "DEACTIVATED") {
    return NextResponse.json(
      { error: "Organization has been deactivated" },
      { status: 403 },
    );
  }
  if (opts.requireActive && org.status !== "ACTIVE") {
    return orgNotActiveResponse(org.status);
  }
  if (opts.canSponsor === true && !org.canSponsor) {
    return NextResponse.json(
      { error: "This organization does not sponsor bookings" },
      { status: 404 },
    );
  }
  if (opts.canHost === true && !org.canHost) {
    return NextResponse.json(
      { error: "This organization does not host experts" },
      { status: 404 },
    );
  }
  if (
    opts.fundingSource &&
    org.billingAccount?.fundingSource !== opts.fundingSource
  ) {
    return NextResponse.json(
      {
        error: `This endpoint requires ${opts.fundingSource} funding`,
        currentFundingSource: org.billingAccount?.fundingSource ?? null,
      },
      { status: 404 },
    );
  }
  return null;
}

function checkMemberPermissionGate(
  member: OrgMembership | null,
  opts: OrgCapabilityGate,
): NextResponse | null {
  if (!member) {
    return NextResponse.json(
      { error: "Not a member of this organization" },
      { status: 403 },
    );
  }

  const suspendedAdmitted =
    opts.allowSuspended === true && member.status === "SUSPENDED";
  if (
    (member.status !== "ACTIVE" && !suspendedAdmitted) ||
    (suspendedAdmitted && opts.permission)
  ) {
    return NextResponse.json(
      { error: `Membership is ${member.status.toLowerCase()}` },
      { status: 403 },
    );
  }

  if (opts.permission && !hasAnyOrgPermission(member, opts.permission)) {
    const named =
      typeof opts.permission === "string"
        ? opts.permission
        : opts.permission.join(" or ");
    return NextResponse.json(
      { error: `Forbidden — your role does not grant ${named}` },
      { status: 403 },
    );
  }

  return null;
}

/**
 * Require that the session user is an active OrgMembership of the specified
 * organization, holding `opts.permission` when set, and enforce capability
 * and funding-source gates. A platform ADMIN gets a read-only OWNER stub on
 * `readOnly` gates and a 403 on every other gate; admin writes go through
 * the audited `/api/admin/*` doors.
 */
export async function requireOrgAccess(
  organizationId: string,
  opts: OrgCapabilityGate = {},
): Promise<({ error?: never } & OrgAccessGrant) | { error: NextResponse }> {
  const auth = await requireApiAuth({
    expectUser: opts.expectUser,
    onboarded: opts.onboarded,
  });
  if (auth.error) return { error: auth.error };

  const orgLookup = await fetchOrganizationWithBilling(organizationId);
  if (orgLookup.error) return { error: orgLookup.error };
  const { org } = orgLookup;

  setSentryOrgContext({ orgId: org.id });

  const gateError = checkOrgCapabilityGates(org, opts);
  if (gateError) return { error: gateError };

  const userId = auth.session.user.id;
  if (auth.session.user.role === "ADMIN") {
    if (opts.readOnly !== true) {
      return {
        error: NextResponse.json(
          {
            error:
              "Platform admins have read-only access to organizations — act through the back office.",
            code: "ADMIN_READ_ONLY",
          },
          { status: 403 },
        ),
      };
    }
    setSentryOrgContext({ orgId: org.id, orgRole: "ADMIN" });
    const stub: OrgMembership = {
      id: `__admin_stub_${userId}`,
      userId,
      organizationId: org.id,
      status: "ACTIVE",
      role: "OWNER",
      persona: null,
      departmentLabel: null,
      learnerProfileId: null,
      expertProfileId: null,
      payoutRecipient: "SELF",
      rateCardOverrideId: null,
      isExclusive: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    return { session: auth.session, member: stub, org };
  }

  const member = await findMembership(userId, org.id);

  const memberError = checkMemberPermissionGate(member, opts);
  if (memberError) return { error: memberError };

  setSentryOrgContext({
    orgId: org.id,
    orgRole: member!.role,
    orgMembershipId: member!.id,
  });

  return { session: auth.session, member: member!, org };
}

type EventPlanOwner = {
  expertProfileId: string | null;
  organizationId: string | null;
};

async function findEventPlanOwner(
  eventType: EventType,
  eventId: string,
): Promise<EventPlanOwner | null> {
  const planSelect = {
    select: { expertProfileId: true, organizationId: true },
  } as const;
  switch (eventType) {
    case "consultation": {
      const row = await prisma.consultation.findUnique({
        where: { id: eventId },
        select: { consultationPlan: planSelect },
      });
      return row?.consultationPlan ?? null;
    }
    case "mentorship": {
      const row = await prisma.mentorship.findUnique({
        where: { id: eventId },
        select: { mentorshipPlan: planSelect },
      });
      return row?.mentorshipPlan ?? null;
    }
    case "webinar": {
      const row = await prisma.webinar.findUnique({
        where: { id: eventId },
        select: { webinarPlan: planSelect },
      });
      return row?.webinarPlan ?? null;
    }
    case "class": {
      const row = await prisma.class.findUnique({
        where: { id: eventId },
        select: { classPlan: planSelect },
      });
      return row?.classPlan ?? null;
    }
  }
}

/**
 * Host-side actor for an event: ADMIN/STAFF, the plan's own expert (on an
 * organisation's plan, only while its active expert), or an operator of the
 * plan's host org; `null` for anyone else, the learner included.
 * `asParty` judges only the party identity, so a privileged non-party is `null`.
 */
export async function resolveEventHostActor(
  session: {
    user: Pick<Session["user"], "id" | "role" | "expertProfileId">;
  },
  eventType: EventType,
  eventId: string,
  { asParty = false }: { asParty?: boolean } = {},
): Promise<"staff" | "expert" | "host-org" | null> {
  if (!asParty && isPrivileged(session.user.role)) return "staff";

  const plan = await findEventPlanOwner(eventType, eventId);
  if (!plan) return null;

  if (await isNamedExpertOfPlan(prisma, plan, session.user.expertProfileId)) {
    return "expert";
  }
  return (await hasOrgEventAccess(session.user.id, plan.organizationId))
    ? "host-org"
    : null;
}

/** The host-org membership a `host-org` actor acts through, for its audit row. */
export async function resolveHostOrgMembership(
  userId: string,
  eventType: EventType,
  eventId: string,
): Promise<{ organizationId: string; orgMembershipId: string } | null> {
  const plan = await findEventPlanOwner(eventType, eventId);
  if (!plan?.organizationId) return null;
  const member = await prisma.orgMembership.findUnique({
    where: {
      userId_organizationId: { userId, organizationId: plan.organizationId },
    },
    select: { id: true },
  });
  return member
    ? { organizationId: plan.organizationId, orgMembershipId: member.id }
    : null;
}
