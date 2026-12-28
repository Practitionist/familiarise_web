/**
 * An expert member leaves from Compensation, the organisation page they do reach:
 * the page offers the exit, and a refused one comes back there with its reason.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { access, removeMember, replace } = vi.hoisted(() => ({
  replace: vi.fn(),
  access: { current: {} as Record<string, unknown> },
  removeMember: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
  useRouter: () => ({ replace, refresh: vi.fn() }),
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

/** Opens My pay and confirms the exit; the page's request goes to the real route. */
async function leaveFromCompensation() {
  vi.stubGlobal("fetch", (url: string, init?: { method?: string }) =>
    leave(new NextRequest(`https://app.test${url}`, { method: init?.method }), {
      params,
    }),
  );
  render(await CompensationPage({ params }));
  fireEvent.click(screen.getByRole("button", { name: "Leave LearnPro" }));
  fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
}

beforeEach(() => {
  removeMember.mockReset();
  replace.mockReset();
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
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
  it("is on My pay and ends the membership", async () => {
    await leaveFromCompensation();

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard"));
    expect(removeMember).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: "mem_1", force: false }),
    );
  });

  it("stays on My pay, which says why, while they still host sessions", async () => {
    removeMember.mockRejectedValueOnce(
      new MembershipGuardError(
        "EXPERT_HOSTS_SESSIONS",
        "You still host sessions here.",
        409,
        undefined,
        [
          {
            appointmentId: "appt_1",
            kind: "WEBINAR",
            title: "Reading a balance sheet",
            startsAt: null,
          },
        ],
      ),
    );
    await leaveFromCompensation();

    const link = await screen.findByRole("link", {
      name: "Open Reading a balance sheet",
    });
    expect(link.getAttribute("href")).toBe(
      "/dashboard/organization/org_1/appointments/appt_1",
    );
    expect(screen.getByRole("dialog").textContent).toContain(
      "You can’t leave yet",
    );
    expect(replace).not.toHaveBeenCalled();
  });
});
