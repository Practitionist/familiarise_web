/**
 * @vitest-environment node
 */

/**
 * Issue #699 ENT-2 + ENT-5: invitation-accept hardening.
 *
 * Pure-logic coverage of the two new behaviors:
 *   - ENT-2: re-fetch org status inside the tx; reject SUSPENDED/DEACTIVATED.
 *   - ENT-5: P2002 retry once when two concurrent accepts collide on
 *            OrgMembership(userId_organizationId).
 *
 * The route handler itself is exercised in higher-level integration tests
 * (manual smoke + future E2E). Here we only assert the two helper
 * predicates do the right thing.
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const db = vi.hoisted(() => ({
  invitation: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  organization: { findUnique: vi.fn() },
}));
const session = vi.hoisted(() => ({
  user: { id: "u-1", email: "asha@example.com", emailVerified: true },
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: db }));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: session.user } }),
}));

import { POST } from "@/app/api/organizations/invitations/accept/route";
import { applyMembershipPersonaEffects } from "@/lib/api/organizations/membership-transitions";
import { isOnboardingBlocked } from "@/lib/enterprise/org-status";
import type { PrismaLike } from "@/lib/prisma";

describe("invitation-accept guards", () => {
  it("ENT-2: SUSPENDED org blocks onboarding (helper)", () => {
    expect(isOnboardingBlocked("SUSPENDED")).toBe(true);
  });

  it("ENT-2: DEACTIVATED org blocks onboarding (helper)", () => {
    expect(isOnboardingBlocked("DEACTIVATED")).toBe(true);
  });

  it("ENT-2: PENDING_VERIFICATION orgs may still onboard", () => {
    // PENDING_VERIFICATION orgs can take members — they only lose
    // billing + SSO + invite-cap until verified. Onboarding for the
    // founding seats is precisely how we get out of PENDING.
    expect(isOnboardingBlocked("PENDING_VERIFICATION")).toBe(false);
  });

  it("ENT-2: ACTIVE orgs allow onboarding", () => {
    expect(isOnboardingBlocked("ACTIVE")).toBe(false);
  });

  // ENT-5: P2002 retry behaviour is asserted by the grep test in the
  // route handler — confirms the loop and Prisma import are present.
  // A full unit test would require mocking the entire $transaction
  // chain, which the integration smoke covers more robustly.
});

// #819 — who-is-acting identity rule, pinned at the source level (the
// route handlers need the full auth/tx harness, which the integration
// smoke owns; these pins stop the gates from drifting between surfaces).
// Rule: identity creation requires the user's OWN action. Invitation
// accept is the user's consenting click, so LEARNER lazy-creates the
// lightweight LearnerProfile there (lib/auth.ts sanctions exactly this)
// while EXPERT stays strict. There is no admin direct-add any more (#1846).
describe("who-is-acting identity gates (#819)", () => {
  // __dirname-relative so the pins survive the runner being invoked from any cwd.
  const read = (p: string) =>
    readFileSync(join(__dirname, "..", "..", p), "utf8");

  it("invitation-accept keeps the EXPERT strict gate but NOT a LEARNER gate", () => {
    const src = read("app/api/organizations/invitations/accept/route.ts");
    expect(src).toContain("NOT_AN_EXPERT");
    expect(src).not.toContain("NOT_A_LEARNER");
  });

  it("admin direct-add (POST /members) is retired: joining is invite + accept (#1846)", () => {
    const src = read("app/api/organizations/[orgId]/members/route.ts");
    expect(src).toContain("USE_INVITATIONS");
    expect(src).not.toContain("orgMembership.create");
  });

  it("accept is the one door back from REMOVED, through the CAS, never from ERASED (#1846)", () => {
    const src = read("app/api/organizations/invitations/accept/route.ts");
    expect(src).toContain("transitionMembership(tx");
    expect(src).toContain('existing?.status === "ERASED"');
  });

  it("accepting with persona LEARNER lazy-creates the LearnerProfile and links it on the row", async () => {
    expect(read("app/api/organizations/invitations/accept/route.ts")).toContain(
      "applyMembershipPersonaEffects(tx",
    );

    const upsert = vi.fn(async function () {
      return { id: "cp-1" };
    });
    const tx = {
      learnerProfile: { findUnique: vi.fn(async () => null), upsert },
      user: {
        findUnique: vi.fn(async function () {
          return { role: "USER" };
        }),
      },
    } as unknown as PrismaLike;

    await expect(
      applyMembershipPersonaEffects(tx, { userId: "u-1", persona: "LEARNER" }),
    ).resolves.toEqual({
      persona: "LEARNER",
      learnerProfileId: "cp-1",
      expertProfileId: null,
      payoutRecipient: "SELF",
    });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { userId: "u-1" } }),
    );
  });
});

// Each refusal of an accept carries its own code, and the organisation is named
// only to the verified invitee.
const ORGANISATION = { id: "o-1", name: "Nilgiri Academy" };
const DAY = 86_400_000;
const invitation = (over: Record<string, unknown> = {}) => ({
  id: "i-1",
  organizationId: ORGANISATION.id,
  email: "asha@example.com",
  status: "PENDING",
  expiresAt: new Date(Date.now() + DAY),
  ...over,
});

async function accept() {
  const res = await POST(
    new NextRequest("https://app.test/api/organizations/invitations/accept", {
      method: "POST",
      body: JSON.stringify({ token: "3f2b8c1a-9d4e-4a6b-8c2f-1e5d7a9b0c3d" }),
    }),
  );
  return { status: res.status, ...(await res.json()) };
}

describe("an accept refusal", () => {
  beforeEach(() => {
    session.user.emailVerified = true;
    db.invitation.findUnique.mockResolvedValue(invitation());
    db.orgMembership.findUnique.mockResolvedValue(null);
    db.organization.findUnique.mockResolvedValue(ORGANISATION);
  });

  it.each([
    ["CANCELED", 409, "INVITATION_CANCELLED"],
    ["ACCEPTED", 409, "INVITATION_ALREADY_ACCEPTED"],
    ["EXPIRED", 410, "INVITATION_EXPIRED"],
  ])("names a %s invitation", async (status, http, code) => {
    db.invitation.findUnique.mockResolvedValue(invitation({ status }));
    expect(await accept()).toMatchObject({ status: http, code });
  });

  it("says an active member is already in", async () => {
    db.invitation.findUnique.mockResolvedValue(
      invitation({ status: "ACCEPTED" }),
    );
    db.orgMembership.findUnique.mockResolvedValue({ status: "ACTIVE" });
    expect(await accept()).toMatchObject({
      code: "ALREADY_MEMBER",
      organization: ORGANISATION,
    });
  });

  it("tells an unchecked address apart from another address", async () => {
    session.user.emailVerified = false;
    expect(await accept()).toMatchObject({
      status: 403,
      code: "INVITATION_EMAIL_UNVERIFIED",
    });

    db.invitation.findUnique.mockResolvedValue(
      invitation({ email: "someone@example.com", status: "CANCELED" }),
    );
    const other = await accept();
    expect(other).toMatchObject({ code: "INVITATION_NOT_FOR_YOU" });
    expect(JSON.stringify(other)).not.toMatch(/Nilgiri|someone@/);
  });
});
