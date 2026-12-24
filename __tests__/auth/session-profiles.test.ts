/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import {
  SESSION_PROFILES_AND_MEMBERSHIPS_SELECT,
  sessionProfilesAndMemberships,
  type SessionProfilesAndMemberships,
} from "@/lib/auth/session-profiles";
import { projectRow } from "../fixtures/prisma-projection";

const org = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Org ${id}`,
  slug: `org-${id}`,
  status: "ACTIVE",
  canSponsor: true,
  canHost: true,
  brandingProfile: null,
  billingAccount: null,
  ...extra,
});

const membership = (
  organizationId: string,
  role: string,
  persona: string | null,
  status = "ACTIVE",
) => ({
  id: `m_${organizationId}`,
  organizationId,
  role,
  persona,
  status,
  departmentLabel: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  organization: org(organizationId),
});

/** A stored user row, projected through the session's own select. */
function read(row: Record<string, unknown>): SessionProfilesAndMemberships {
  return projectRow<SessionProfilesAndMemberships>(
    {
      id: "u_1",
      email: "a@example.com",
      role: "USER",
      expertProfile: null,
      learnerProfile: null,
      staffProfile: null,
      adminProfile: null,
      orgWorkspaceProfile: null,
      orgMemberships: [],
      ...row,
    },
    { select: SESSION_PROFILES_AND_MEMBERSHIPS_SELECT },
  );
}

describe("the session's profiles and memberships", () => {
  it("carries the wallet balance as a number of paise, as the payer picker reads it", () => {
    const out = sessionProfilesAndMemberships(
      read({
        orgMemberships: [
          {
            ...membership("wipro", "MEMBER", "LEARNER"),
            organization: org("wipro", {
              billingAccount: {
                fundingSource: "WALLET",
                walletBalancePaise: BigInt(250_000),
              },
            }),
          },
        ],
      }),
    );
    expect(out.organizationMemberships[0]?.walletBalancePaise).toBe(250_000);
  });

  it("Charlotte: an OWNER who delivers here carries persona EXPERT", () => {
    const out = sessionProfilesAndMemberships(
      read({
        expertProfile: { id: "ep_charlotte", headline: "x" },
        orgMemberships: [membership("iitm", "OWNER", "EXPERT")],
      }),
    );
    expect(out.personas).toEqual(["EXPERT"]);
    expect(out.profiles.expertProfileId).toBe("ep_charlotte");
    expect(out.organizationMemberships).toEqual([
      expect.objectContaining({
        organizationId: "iitm",
        role: "OWNER",
        persona: "EXPERT",
      }),
    ]);
  });

  it("Priya: a MEMBER with persona LEARNER; a removed membership is not read", () => {
    const out = sessionProfilesAndMemberships(
      read({
        learnerProfile: { id: "lp_priya" },
        orgMemberships: [
          membership("wipro", "MEMBER", "LEARNER"),
          membership("old", "MEMBER", "LEARNER", "REMOVED"),
        ],
      }),
    );
    expect(out.personas).toEqual(["LEARNER"]);
    expect(out.organizationMemberships.map((m) => m.organizationId)).toEqual([
      "wipro",
    ]);
    expect(out.organizationMemberships[0]).toMatchObject({
      role: "MEMBER",
      persona: "LEARNER",
    });
  });

  it("an admin holds no persona and keeps the admin profile id", () => {
    const out = sessionProfilesAndMemberships(
      read({ role: "ADMIN", adminProfile: { id: "ap_1", notes: null } }),
    );
    expect(out.personas).toEqual([]);
    expect(out.profiles.adminProfileId).toBe("ap_1");
    expect(out.organizationMemberships).toEqual([]);
  });

  it("a fresh sign-up has no persona, no profile and no membership", () => {
    const out = sessionProfilesAndMemberships(read({}));
    expect(out).toEqual({
      profiles: {
        expertProfileId: null,
        learnerProfileId: null,
        staffProfileId: null,
        adminProfileId: null,
        orgWorkspaceProfileId: null,
      },
      personas: [],
      organizationMemberships: [],
    });
  });

  it("an expert whose profile row exists is an expert, with no mirror column to drift", () => {
    const out = sessionProfilesAndMemberships(
      read({ expertProfile: { id: "ep_andrew" } }),
    );
    expect(out.personas).toEqual(["EXPERT"]);
  });
});
