/**
 * @jest-environment node
 */

/**
 * Who reaches the invitation email routes, through the real requireOrgAccess:
 * an OWNER or MAINTAINER of the organisation; no other organisation role, no
 * outsider, no manager of another organisation; platform staff read the list
 * (read-only) and send nothing.
 */

import { NextRequest } from "next/server";

let mockSessionUser = { id: "u-OWNER", role: "USER" };
const MEMBERSHIPS: Record<string, { organizationId: string; role: string }> = {
  "u-OWNER": { organizationId: "org-1", role: "OWNER" },
  "u-MAINTAINER": { organizationId: "org-1", role: "MAINTAINER" },
  "u-BILLING_ADMIN": { organizationId: "org-1", role: "BILLING_ADMIN" },
  "u-MANAGER": { organizationId: "org-1", role: "MANAGER" },
  "u-SUPPORT": { organizationId: "org-1", role: "SUPPORT" },
  "u-MEMBER": { organizationId: "org-1", role: "MEMBER" },
  "u-other-org-owner": { organizationId: "org-2", role: "OWNER" },
};

jest.mock("next/headers", () => ({ headers: async () => new Headers() }));
jest.mock("@/lib/auth-session-lookup", () => ({
  __esModule: true,
  lookupSession: async () => ({
    kind: "found",
    session: {
      user: {
        ...mockSessionUser,
        email: "x@acme.test",
        twoFactorEnabled: true,
      },
      session: { createdAt: new Date(), reauthenticatedAt: null },
    },
  }),
}));
jest.mock("@/lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: jest.fn().mockResolvedValue(null),
  orgInviteLimiter: {},
}));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    organization: {
      findUnique: async () => ({
        id: "org-1",
        name: "Acme",
        status: "ACTIVE",
        canSponsor: true,
        canHost: true,
        billingAccount: null,
      }),
    },
    orgMembership: {
      findUnique: async (args: {
        where: {
          userId_organizationId: { userId: string; organizationId: string };
        };
      }) => {
        const { userId, organizationId } = args.where.userId_organizationId;
        const m = MEMBERSHIPS[userId];
        if (!m || m.organizationId !== organizationId) return null;
        return {
          id: `m-${userId}`,
          userId,
          organizationId,
          role: m.role,
          persona: m.role === "MEMBER" ? "LEARNER" : null,
          status: "ACTIVE",
        };
      },
    },
    invitation: { findFirst: async () => null, findMany: async () => [] },
    emailOutbox: { findMany: async () => [] },
    emailSendingStop: { findUnique: async () => null },
    $queryRaw: async () => [{ used: 0, oldest: null }],
  },
}));

import { GET as listInvitations } from "@/app/api/organizations/[orgId]/invitations/route";
import { POST as resend } from "@/app/api/organizations/[orgId]/invitations/[invitationId]/resend/route";
import { POST as sendUnsent } from "@/app/api/organizations/[orgId]/invitations/send-unsent/route";

const INVITATION = "00000000-0000-4000-8000-0000000000a1";
const req = (method: string) =>
  new NextRequest("https://app.test/api/organizations/org-1/invitations", {
    method,
  });

const call = {
  list: () =>
    listInvitations(req("GET"), {
      params: Promise.resolve({ orgId: "org-1" }),
    }),
  resend: () =>
    resend(req("POST"), {
      params: Promise.resolve({ orgId: "org-1", invitationId: INVITATION }),
    }),
  sendUnsent: () =>
    sendUnsent(req("POST"), { params: Promise.resolve({ orgId: "org-1" }) }),
};

// The allowed callers reach the handler: no such invitation (404), nothing unsent (200).
const REACHED = { list: 200, resend: 404, sendUnsent: 200 };

describe("invitation email routes: who gets through", () => {
  it.each(["OWNER", "MAINTAINER"])("an organisation %s", async (role) => {
    mockSessionUser = { id: `u-${role}`, role: "USER" };
    for (const [name, run] of Object.entries(call)) {
      expect([name, (await run()).status]).toEqual([
        name,
        REACHED[name as keyof typeof REACHED],
      ]);
    }
  });

  it.each([
    "u-BILLING_ADMIN",
    "u-MANAGER",
    "u-SUPPORT",
    "u-MEMBER",
    "u-outsider",
    "u-other-org-owner",
  ])("%s is refused everywhere", async (id) => {
    mockSessionUser = { id, role: "USER" };
    for (const [name, run] of Object.entries(call)) {
      expect([name, (await run()).status]).toEqual([name, 403]);
    }
  });

  it("platform staff read the list and send nothing", async () => {
    mockSessionUser = { id: "u-staff", role: "ADMIN" };
    expect((await call.list()).status).toBe(200);
    for (const run of [call.resend, call.sendUnsent]) {
      const res = await run();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "ADMIN_READ_ONLY" });
    }
  });
});
