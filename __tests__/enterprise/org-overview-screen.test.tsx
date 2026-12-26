/**
 * What the Overview renders: a new organisation keeps what needs its owner, a
 * failed billing read says so, a zero allowance is not "No limit", and a
 * session past its rejoin window is not the next one.
 */
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { timezone: "Asia/Kolkata" } } }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

import { MemberOverview } from "@/app/dashboard/organization/[orgId]/home/MemberOverview";
import { OperatorOverview } from "@/app/dashboard/organization/[orgId]/home/OperatorOverview";
import { UsageMeter } from "@/app/dashboard/organization/[orgId]/home/OverviewParts";
import type { OrgMemberOverview } from "@/lib/data/org-overview";

const viewer = {
  role: "OWNER" as const,
  persona: null,
  canSponsor: true,
  canHost: false,
  expertProfileId: null,
};

const analytics = {
  status: "ACTIVE",
  capabilities: { canSponsor: true, canHost: false },
  activation: {
    hasContract: false,
    buyerAddressComplete: false,
    unsentInvitationCount: 1,
    pendingInvitationCount: 1,
    suspendedMemberUpcomingCount: 0,
  },
  members: { total: 1, active: 1 },
  programs: { total: 0, active: 0, activeAssignments: 0, people: 0 },
  wallet: null,
  invoices: null,
  earnings: null,
};

function show(ui: ReactElement, billingFails = false, data = analytics) {
  vi.stubGlobal("fetch", async (url: string) => {
    if (billingFails && url.endsWith("/billing")) {
      return new Response("{}", { status: 500 });
    }
    return new Response(JSON.stringify({ data: [] }), {
      headers: { "content-type": "application/json" },
    });
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["org-analytics", "o"], data);
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const operator = (
  <OperatorOverview orgId="o" orgName="Academy" viewer={viewer} />
);

describe("the operator Overview", () => {
  it("shows what needs the owner of a new organisation", () => {
    show(operator);
    expect(screen.getByText("1 invitation wasn’t emailed")).toBeTruthy();
    expect(screen.getByText("Get started")).toBeTruthy();
  });

  it("says when delivery couldn't be checked", () => {
    show(operator, false, {
      ...analytics,
      activation: {
        ...analytics.activation,
        unsentInvitationCount: null as unknown as number,
      },
    });
    expect(screen.getByText(/couldn.t check everything/)).toBeTruthy();
  });

  it("says when the billing figures couldn't be read", async () => {
    show(operator, true, {
      ...analytics,
      members: { total: 5, active: 5 },
    });
    expect(
      await screen.findByText("Couldn’t load your billing figures"),
    ).toBeTruthy();
  });
});

it("a zero allowance is not an unlimited one", () => {
  render(<UsageMeter used={0} total={0} label="0 of 0 sessions" />);
  expect(screen.queryByText("No limit")).toBeNull();
  expect(screen.getByText("0%")).toBeTruthy();
});

it("a session past its rejoin window is not the next one", () => {
  const ago = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const session = {
    id: "a1",
    appointmentType: "WEBINAR",
    consultation: null,
    mentorship: null,
    class: null,
    webinar: {
      status: "SCHEDULED",
      webinarPlan: { title: "Over", expertProfile: null },
    },
    occurrences: [
      {
        id: "s1",
        startsAt: ago(120),
        endsAt: ago(60),
        isTentative: false,
        completionStatus: null,
      },
    ],
  };
  show(
    <MemberOverview
      orgId="o"
      orgName="Academy"
      viewerId="u1"
      viewer={{ ...viewer, role: "MEMBER" as never, persona: null }}
      kind="member"
      data={{
        sessions: [session] as unknown as OrgMemberOverview["sessions"],
        allowances: [],
        owed: null,
        expertShareBps: null,
        requestCount: 0,
      }}
    />,
  );
  expect(screen.queryByText("Over")).toBeNull();
  expect(screen.getByText("No sessions yet")).toBeTruthy();
});
