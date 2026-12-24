/**
 * An expert member leaves from Compensation, the organisation page they do reach:
 * the page offers the exit, and a refused one comes back there with its reason.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { access, removeMember } = vi.hoisted(() => ({
  access: { current: {} as Record<string, unknown> },
  removeMember: vi.fn(),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: async () => access.current,
}));
vi.mock("@/lib/prisma", () => ({
  default: {
    orgMembership: {
      findUnique: async () => ({
        id: "mem_1",
        role: "MEMBER",
        status: "ACTIVE",
      }),
    },
  },
}));
vi.mock("@/lib/enterprise/member-removal", () => ({ removeMember }));
vi.mock("@/lib/data/org-member-arrangement", () => ({
  getMyArrangementData: async () => ({
    rateCard: {
      source: "orgDefault",
      platformBps: 1000,
      orgBps: 1000,
      expertBps: 8000,
      effectiveFrom: null,
    },
    scopedRateCards: [],
    payoutAccount: null,
    earnings: [],
    upcomingSessions: [],
  }),
}));
vi.mock(
  "@/app/dashboard/organization/[orgId]/compensation/OrgScopedEarnings",
  () => ({ OrgScopedEarnings: () => null }),
);

import CompensationPage from "@/app/dashboard/organization/[orgId]/compensation/page";
import { POST as leave } from "@/app/api/organizations/[orgId]/members/leave/route";
import { MembershipGuardError } from "@/lib/enterprise/membership-guards";

const params = Promise.resolve({ orgId: "org_1" });

async function openCompensation(query: { leaveError?: string } = {}) {
  render(
    await CompensationPage({ params, searchParams: Promise.resolve(query) }),
  );
  const form = screen
    .getByRole("button", { name: "Confirm leave organization", hidden: true })
    .closest("form");
  return form?.getAttribute("action") ?? "";
}

const submit = (action: string) =>
  leave(
    new NextRequest(`https://app.test${action}`, {
      method: "POST",
      headers: { accept: "text/html,application/xhtml+xml" },
    }),
    { params },
  );

beforeEach(() => {
  access.current = {
    session: { user: { id: "user_1" } },
    member: {
      id: "mem_1",
      role: "MEMBER",
      persona: "EXPERT",
      expertProfileId: "exp_1",
      payoutRecipient: "SELF",
      rateCardOverrideId: null,
    },
    org: { id: "org_1", name: "LearnPro", slug: "learnpro", canHost: true },
  };
});

describe("an expert member's exit", () => {
  it("is on Compensation and ends the membership", async () => {
    const response = await submit(await openCompensation());

    expect(removeMember).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: "mem_1", force: false }),
    );
    expect(response.headers.get("location")).toBe("https://app.test/dashboard");
  });

  it("comes back to Compensation, which says why, while they still host sessions", async () => {
    removeMember.mockRejectedValueOnce(
      new MembershipGuardError("EXPERT_HOSTS_SESSIONS", "refused", 409),
    );
    const response = await submit(await openCompensation());
    const back = new URL(response.headers.get("location") ?? "");
    expect(back.pathname).toBe("/dashboard/organization/org_1/compensation");

    cleanup();
    await openCompensation(Object.fromEntries(back.searchParams));
    expect(screen.getByRole("alert").textContent).toContain(
      "You still host sessions on this organization's offerings.",
    );
  });
});
