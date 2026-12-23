/**
 * @vitest-environment node
 */

/**
 * One onboarding gate for invitees: accept refuses a not-yet-onboarded user
 * (every role) with a link to the gate; once the gate has run, the default
 * LEARNER row with no profile passes `requireOnboarded`, and a new EXPERT
 * invitee can reach add mode. Org members never land in the B2C wizard.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockLookupSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-session-lookup", () => ({
  lookupSession: (...a: unknown[]) => mockLookupSession(...a),
  SessionLookupFailedError: class extends Error {},
}));
const mockHeaders = vi.hoisted(() => vi.fn(() => new Headers()));
vi.mock("next/headers", () => ({
  headers: async () => mockHeaders(),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("../../lib/observability/identity", () => ({
  setSentryIdentityFromSession: vi.fn(),
}));
vi.mock("../../lib/profiles/ensure-org-workspace-profile", () => ({
  ensureOrgWorkspaceProfile: vi.fn(async () => "owp_1"),
}));
const mockRequireApiAuth = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: () => mockRequireApiAuth(),
}));
vi.mock("../../lib/compliance/dpdp", () => ({
  checkConsent: vi.fn(async () => true),
  ensureConsentPurposes: vi.fn(),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInviteAccepted: vi.fn(async () => []),
}));
vi.mock("../../lib/novu", () => ({ attemptTrigger: vi.fn() }));
vi.mock("../../lib/email", () => ({
  attemptOnboardingEmail: vi.fn(),
  stageOrgWelcomeEmail: vi.fn(async () => null),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(),
}));
vi.mock("../../lib/api/organizations/membership-transitions", () => ({
  applyMembershipPersonaEffects: vi.fn(),
  recomputeConsultantIsIndependent: vi.fn(),
}));
vi.mock("../../lib/enterprise/transitions", () => ({
  transitionMembership: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(),
    invitation: { findUnique: vi.fn(), findFirst: vi.fn() },
    orgMembership: { findFirst: vi.fn() },
  },
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { POST as acceptInvitation } from "../../app/api/organizations/invitations/accept/route";
import { requireNotOnboarded, requireOnboarded } from "../../lib/auth-guard";
import { canAddConsultantIdentity } from "../../utils/onboarding-shared";
import {
  InvitationAcceptBodySchema,
  invitationAcceptBody,
} from "../../schemas/organizations";

const mockInvitation = prisma.invitation.findUnique as unknown as Mock;
const mockMembership = prisma.orgMembership.findFirst as unknown as Mock;
const mockTransaction = prisma.$transaction as unknown as Mock;

const EMAIL = "new@example.com";

function sessionUser(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-new",
    email: EMAIL,
    emailVerified: true,
    name: "New Person",
    role: "USER",
    banned: false,
    onboardingCompleted: false,
    expertProfileId: null,
    learnerProfileId: null,
    staffProfileId: null,
    orgWorkspaceProfileId: null,
    ...overrides,
  };
}

const INVITATION_ID = "01a25518-8500-7000-8000-0000000000a1";
const TOKEN = "3f1c2b9a-8e4d-4f30-92ab-45cd6f1c2b9a";

it("the invite page's accept body is what the accept route parses: the token, never the id", () => {
  for (const consent of [false, true]) {
    const sent = JSON.parse(
      JSON.stringify(invitationAcceptBody(TOKEN, consent)),
    );
    expect(InvitationAcceptBodySchema.parse(sent)).toEqual(sent);
    expect(sent.token).toBe(TOKEN);
  }
  expect(
    InvitationAcceptBodySchema.safeParse({ invitationId: INVITATION_ID })
      .success,
  ).toBe(false);
});

function acceptRequest() {
  return new NextRequest(
    "https://x.test/api/organizations/invitations/accept",
    {
      method: "POST",
      body: JSON.stringify(invitationAcceptBody(TOKEN, false)),
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockHeaders.mockImplementation(() => new Headers());
  mockMembership.mockResolvedValue(null);
  (prisma.invitation.findFirst as unknown as Mock).mockResolvedValue(null);
});

describe.each(["MANAGER", "EXPERT"])(
  "a brand-new user invited as %s",
  (role) => {
    beforeEach(() => {
      mockInvitation.mockResolvedValue({
        id: INVITATION_ID,
        token: TOKEN,
        organizationId: "org_1",
        email: EMAIL,
        role,
        status: "PENDING",
        expiresAt: new Date(Date.now() + 86_400_000),
      });
    });

    it("is sent to the gate by accept, which writes nothing", async () => {
      mockRequireApiAuth.mockResolvedValue({
        session: { user: sessionUser() },
      });
      const res = await acceptInvitation(acceptRequest());
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe("ONBOARDING_REQUIRED");
      expect(body.gateHref).toBe(
        `/onboarding/gate?callbackUrl=${encodeURIComponent(`/organizations/invite/${TOKEN}`)}`,
      );
      expect(mockInvitation).toHaveBeenCalledWith(
        expect.objectContaining({ where: { token: TOKEN } }),
      );
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it("passes requireOnboarded after the gate, with no consultee profile", async () => {
      mockLookupSession.mockResolvedValue({
        kind: "session",
        session: {
          session: { id: "s1" },
          user: sessionUser({ onboardingCompleted: true }),
        },
      });
      await expect(requireOnboarded()).resolves.toMatchObject({
        user: { id: "user-new" },
      });
    });
  },
);

it("a brand-new EXPERT invitee reaches add mode once the gate has run", () => {
  // The invite page's NOT_A_CONSULTANT link leads into the wizard's add mode.
  expect(
    canAddConsultantIdentity(sessionUser({ onboardingCompleted: true })),
  ).toBe(true);
  expect(canAddConsultantIdentity(sessionUser())).toBe(false);
});

describe("org members never run the B2C wizard", () => {
  beforeEach(() => {
    mockLookupSession.mockResolvedValue({
      kind: "session",
      session: { session: { id: "s1" }, user: sessionUser() },
    });
    mockMembership.mockResolvedValue({ id: "m_1" });
  });

  it("requireOnboarded sends an SSO JIT member to the gate", async () => {
    mockHeaders.mockImplementation(
      () => new Headers({ "x-pathname": "/dashboard/organization/org_1/home" }),
    );
    await expect(requireOnboarded()).rejects.toThrow(
      `REDIRECT /onboarding/gate?callbackUrl=${encodeURIComponent("/dashboard/organization/org_1/home")}`,
    );
  });

  it("the wizard guard redirects a member to the gate, keeping callbackUrl", async () => {
    mockHeaders.mockImplementation(
      () =>
        new Headers({
          "x-pathname": "/form/onboarding?callbackUrl=%2Fdashboard",
        }),
    );
    await expect(requireNotOnboarded()).rejects.toThrow(
      `REDIRECT /onboarding/gate?callbackUrl=${encodeURIComponent("/dashboard")}`,
    );
  });

  it("a user with no membership still goes to the wizard", async () => {
    mockMembership.mockResolvedValue(null);
    await expect(requireOnboarded()).rejects.toThrow(
      "REDIRECT /form/onboarding",
    );
  });

  it("a verified invitee with no membership yet goes to the gate", async () => {
    mockMembership.mockResolvedValue(null);
    (prisma.invitation.findFirst as unknown as Mock).mockResolvedValue({
      id: "inv_1",
    });
    await expect(requireOnboarded()).rejects.toThrow(
      "REDIRECT /onboarding/gate",
    );
  });

  it("never sends an operator to the wizard or the gate", async () => {
    mockLookupSession.mockResolvedValue({
      kind: "session",
      session: {
        session: { id: "s1" },
        user: sessionUser({ role: "STAFF", twoFactorEnabled: true }),
      },
    });
    await expect(requireOnboarded()).resolves.toBeDefined();
    await expect(requireNotOnboarded()).rejects.toThrow("REDIRECT /dashboard");
  });
});

describe("the shared isFullyOnboarded predicate in the guards", () => {
  it("admits an onboarded USER with no persona: completion writes its profile with the flag", async () => {
    mockLookupSession.mockResolvedValue({
      kind: "session",
      session: {
        session: { id: "s1" },
        user: sessionUser({ role: "USER", onboardingCompleted: true }),
      },
    });
    await expect(requireOnboarded()).resolves.toMatchObject({
      user: { role: "USER" },
    });
  });

  it("keeps a fully onboarded user out of the wizard", async () => {
    mockLookupSession.mockResolvedValue({
      kind: "session",
      session: {
        session: { id: "s1" },
        user: sessionUser({ onboardingCompleted: true }),
      },
    });
    await expect(requireNotOnboarded()).rejects.toThrow("REDIRECT /dashboard");
  });
});
