/**
 * @vitest-environment node
 */

/**
 * Anti-lockout regression for PATCH `/api/organizations/[orgId]/members/[memberId]`.
 *
 * The route refuses to demote or `REMOVED`-status the only active OWNER
 * so an org can never end up ownerless. This is a load-bearing
 * invariant — if it regresses, a single accidental PATCH can orphan an
 * entire tenant's billing surface. The check runs inside a
 * Serializable-equivalent $transaction so concurrent demotes can't both
 * believe there's a second owner.
 *
 * The test mocks `prisma.$transaction` to pass its callback a tiny tx
 * shim (matching the shape the route uses) + mocks `requireOrgAccess`
 * to simulate an OWNER-level caller. Follows the pattern from
 * __tests__/booking-algorithm/authorization.test.ts.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: {
      findFirst: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
    },
    user: {
      update: vi.fn().mockResolvedValue({ id: "u-victim" }),
    },
    orgAuditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    $disconnect: vi.fn(),
  },
}));

vi.mock("../../lib/auth-helpers", () => {
  // Inline the role-rank comparator so the test doesn't need to import
  // the real module (which transitively pulls in better-auth). Keep the rank list in sync with
  // lib/auth-helpers.ts — the ordering OWNER > MAINTAINER > MANAGER >
  // SUPPORT > MEMBER is a documented invariant from
  // docs/enterprise/00-foundations/04-roles-and-permissions.md.
  const RANK: Record<string, number> = {
    OWNER: 5,
    MAINTAINER: 4,
    MANAGER: 3,
    SUPPORT: 2,
    MEMBER: 1,
  };
  return {
    requireOrgAccess: vi.fn(),
    orgRoleSatisfies: (caller: string, minimum: string) =>
      (RANK[caller] ?? 0) >= (RANK[minimum] ?? 0),
  };
});

import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { PATCH } from "@/app/api/organizations/[orgId]/members/[memberId]/route";

const mockedPrisma = prisma as unknown as {
  orgMembership: {
    findFirst: Mock;
    count: Mock;
    update: Mock;
  };
  user: { update: Mock };
  orgAuditLog: { create: Mock };
  $queryRaw: Mock;
  $transaction: Mock;
};
const mockedRequireOrgAccess = requireOrgAccess as Mock;

function ownerAccess() {
  return {
    error: null,
    session: { user: { id: "u-owner", email: "owner@test.com" } },
    member: { id: "m-owner-actor", role: "OWNER" },
    org: { id: "org-1", name: "Acme", status: "ACTIVE" },
  };
}

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/organizations/org-1/members/m-1", {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  }) as unknown as NextRequest;
}

function makeParams(orgId = "org-1", memberId = "m-target") {
  return {
    params: Promise.resolve({ orgId, memberId }),
  };
}

function wireTxShim() {
  // $transaction(fn) — invoke the callback with a tx that proxies
  // through to the module-level mocks. Matches the route's expected
  // shape; nothing about the isolation level matters for unit coverage.
  mockedPrisma.$transaction.mockImplementation(async (fn: unknown) => {
    const tx = {
      $queryRaw: mockedPrisma.$queryRaw,
      orgMembership: mockedPrisma.orgMembership,
      orgAuditLog: mockedPrisma.orgAuditLog,
      chatChannelDirtyMark: { createMany: vi.fn() },
      notificationOutbox: { upsert: vi.fn().mockResolvedValue(null) },
      user: {
        ...mockedPrisma.user,
        // #1700 — the membership-changed email is staged inside this
        // transaction and resolves its recipients through `tx`. No
        // recipients keeps the pin on the anti-lockout rule alone.
        findMany: vi.fn().mockResolvedValue([]),
      },
    };
    return (fn as (tx: unknown) => unknown)(tx);
  });
}

describe("PATCH /api/organizations/[orgId]/members/[memberId] — anti-lockout", () => {
  beforeEach(() => {
    mockedRequireOrgAccess.mockResolvedValue(ownerAccess());
    wireTxShim();
  });

  it("refuses to demote the only active OWNER (409)", async () => {
    // Target member is OWNER; no other active OWNERs in the org.
    mockedPrisma.orgMembership.findFirst.mockResolvedValueOnce({
      id: "m-target",
      organizationId: "org-1",
      role: "OWNER",
      status: "ACTIVE",
      userId: "u-victim",
    });
    mockedPrisma.$queryRaw.mockResolvedValueOnce([{ id: "m-target" }]);

    const res = (await PATCH(
      makeRequest({ role: "MAINTAINER" }),
      makeParams(),
    )) as Response;

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("LAST_OWNER");
    // Critical: membership.update must NOT have fired
    expect(mockedPrisma.orgMembership.update).not.toHaveBeenCalled();
  });

  it("refuses to REMOVED-status the only active OWNER (409)", async () => {
    mockedPrisma.orgMembership.findFirst.mockResolvedValueOnce({
      id: "m-target",
      organizationId: "org-1",
      role: "OWNER",
      status: "ACTIVE",
      userId: "u-victim",
    });
    mockedPrisma.$queryRaw.mockResolvedValueOnce([{ id: "m-target" }]);

    const res = (await PATCH(
      makeRequest({ status: "REMOVED" }),
      makeParams(),
    )) as Response;

    expect(res.status).toBe(409);
    expect(mockedPrisma.orgMembership.update).not.toHaveBeenCalled();
  });

  it("allows demoting an OWNER when another active OWNER exists", async () => {
    mockedPrisma.orgMembership.findFirst.mockResolvedValueOnce({
      id: "m-target",
      organizationId: "org-1",
      role: "OWNER",
      persona: null,
      status: "ACTIVE",
      userId: "u-victim",
    });
    // One other active OWNER present → demotion is safe
    mockedPrisma.$queryRaw.mockResolvedValueOnce([
      { id: "m-other" },
      { id: "m-target" },
    ]);
    mockedPrisma.orgMembership.update.mockResolvedValueOnce({
      id: "m-target",
      role: "MAINTAINER",
      status: "ACTIVE",
    });

    const res = (await PATCH(
      makeRequest({ role: "MAINTAINER" }),
      makeParams(),
    )) as Response;

    expect(res.status).toBe(200);
    // A rung change keeps the persona, so the profile links are untouched.
    expect(mockedPrisma.orgMembership.update).toHaveBeenCalledWith({
      where: { id: "m-target" },
      data: { role: "MAINTAINER" },
    });
  });

  it("blocks a LEARNER → EXPERT persona switch with 409", async () => {
    // Separate invariant (docs/enterprise/00-foundations/04-roles-and-permissions.md):
    // the two personas imply different profile types, so a switch is a
    // remove + re-invite rather than an in-place mutation.
    mockedPrisma.orgMembership.findFirst.mockResolvedValueOnce({
      id: "m-target",
      organizationId: "org-1",
      role: "MEMBER",
      persona: "LEARNER",
      status: "ACTIVE",
      userId: "u-target",
    });

    const res = (await PATCH(
      makeRequest({ persona: "EXPERT" }),
      makeParams(),
    )) as Response;

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("ROLE_TRANSITION_BLOCKED");
    expect(mockedPrisma.orgMembership.update).not.toHaveBeenCalled();
  });
});
