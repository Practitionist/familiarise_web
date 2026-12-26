/**
 * Operator view reads nothing that belongs to the signed-in operator: no owner
 * action items from a cached owner read, no self-only Account or Notifications
 * form, no owner-only expert queries, and every time names its zone.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockSessionUser: Record<string, unknown> = vi.hoisted(() => ({
  id: "u_operator",
  role: "STAFF",
  timezone: "Pacific/Tarawa",
  learnerProfileId: null,
  expertProfileId: null,
  organizationMemberships: [],
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/dashboard/learner/cp_learner/home",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: mockSessionUser }, isPending: false }),
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => ({ user: mockSessionUser }),
}));
// The operator gave a reason just now.
vi.mock("../../lib/prisma", async (original) => ({
  ...(await original<typeof import("../../lib/prisma")>()),
  default: {
    $queryRaw: async () => [{ ownerUserId: "u_owner", viewedAt: new Date() }],
  },
}));
vi.mock("../../components/dashboard/account", () => ({
  AccountSettings: () => <p>operator account form</p>,
}));

import HomeTab from "../../app/dashboard/learner/[learnerId]/(features)/home/HomeTab";
import LearnerAccountPage from "../../app/dashboard/learner/[learnerId]/(features)/settings/account/page";
import ExpertAccountPage from "../../app/dashboard/expert/[expertId]/(features)/settings/account/page";
import { useExpertDemand } from "../../app/dashboard/expert/[expertId]/(features)/settings/use-expert-demand";
import { useExpertShareHref } from "../../hooks/useExpertShareHref";
import { getPersonalViewerZone } from "../../lib/time/viewer-zone-server";
import { formatForViewer } from "../../lib/time/viewer-zone";
import type { TLearnerEventsResponse } from "../../types/learner-events";

const EMPTY_EVENTS: TLearnerEventsResponse = {
  consultations: [],
  mentorships: [],
  webinars: [],
  classes: [],
  trials: [],
};

const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: [] }),
  });
});
afterEach(() => {
  global.fetch = originalFetch;
});

const wrapper = (qc: QueryClient) =>
  function Wrapper({ children }: Readonly<{ children: React.ReactNode }>) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };

describe("learner Home in operator view", () => {
  it("ignores the operator's own cached rating prompts and removal cases", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    qc.setQueryData(
      ["reviewable-sessions"],
      [
        {
          appointmentId: "a_own",
          expertProfileId: "cp_x",
          expertName: "Grace Anderson",
          existingReview: null,
        },
      ],
    );
    qc.setQueryData(
      ["support-requests", "session", "home"],
      [
        {
          id: "case_own",
          category: "CONDUCT_REMOVAL",
          status: "OPEN",
          appointment: { planTitle: "Own seat" },
        },
      ],
    );
    render(
      <QueryClientProvider client={qc}>
        <HomeTab
          learner={{
            userId: "u_learner",
            name: "Samantha Anderson",
            image: null,
          }}
          viewerOwnsProfile={false}
          eventsData={EMPTY_EVENTS}
          learnerId="cp_learner"
          viewerZone={{ zone: "Pacific/Tarawa", own: false }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Samantha Anderson's home")).toBeInTheDocument();
    expect(screen.queryByText(/How was your session/)).toBeNull();
    expect(screen.queryByText(/reviewing your removal/)).toBeNull();
  });
});

// The renewal card reads only these fields; the Prisma payload type is wider.
const lowSessionMentorship = {
  id: "sub_1",
  status: "COMPLETED",
  mentorshipPlanId: "plan_1",
  sessionsTotal: 1,
  sessionsRefunded: 0,
  renewal: null,
  mentorshipPlan: {
    id: "plan_1",
    title: "Basic Mentorship",
    totalSessions: 1,
    expertProfile: { user: { name: "Michael Anderson", image: null } },
  },
  appointment: { id: "appt_sub", occurrences: [], payments: [] },
} as unknown as TLearnerEventsResponse["mentorships"][number];

describe("learner Home renewal card", () => {
  it.each([
    [true, 1],
    [false, 0],
  ])(
    "offers Renew mentorship only when the viewer owns the profile (owner: %s)",
    (viewerOwnsProfile, shown) => {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <HomeTab
            learner={{ userId: "u_learner", name: "Daniel Brown", image: null }}
            viewerOwnsProfile={viewerOwnsProfile}
            eventsData={{
              ...EMPTY_EVENTS,
              mentorships: [lowSessionMentorship],
            }}
            learnerId="cp_learner"
            viewerZone={{ zone: "Asia/Kolkata", own: viewerOwnsProfile }}
          />
        </QueryClientProvider>,
      );
      expect(screen.queryAllByText("Renew mentorship")).toHaveLength(shown);
    },
  );
});

const PROFILE_ID = "0193a8b2-0000-7000-8000-0000000000c1";

describe("self-only settings in operator view", () => {
  it.each([
    [
      "learner",
      () =>
        LearnerAccountPage({
          params: Promise.resolve({ learnerId: PROFILE_ID }),
        }),
    ],
    [
      "expert",
      () =>
        ExpertAccountPage({
          params: Promise.resolve({ expertId: PROFILE_ID }),
        }),
    ],
  ] as const)(
    "shows the %s's Account section as owner-only, never the operator's form",
    async (owner, page) => {
      render(await page());
      expect(
        screen.getByText(
          `Only the ${owner} can see and change these settings.`,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("operator account form")).toBeNull();
    },
  );
});

describe("expert pages in operator view", () => {
  it("asks for neither the share link nor the booking load", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const share = renderHook(() => useExpertShareHref("cp_expert"), {
      wrapper: wrapper(qc),
    });
    const demand = renderHook(() => useExpertDemand("cp_expert"), {
      wrapper: wrapper(qc),
    });
    expect(share.result.current).toBe("/explore/experts/cp_expert");
    expect(demand.result.current.fetchStatus).toBe("idle");
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("times in operator view", () => {
  it("names the zone on someone else's dashboard and stays unlabelled for the owner", async () => {
    // 03:30 UTC on 23 Nov 2026 is 3:30 pm in Tarawa (UTC+12).
    const at = "2026-11-23T03:30:00.000Z";
    const inspecting = await getPersonalViewerZone("learner", "cp_learner");
    expect(inspecting).toEqual({ zone: "Pacific/Tarawa", own: false });
    expect(formatForViewer(at, inspecting, "EEE, d MMM · h:mm a")).toMatch(
      /^Mon, 23 Nov · 3:30 PM \S+$/,
    );
    mockSessionUser.learnerProfileId = "cp_learner";
    const owner = await getPersonalViewerZone("learner", "cp_learner");
    expect(owner.own).toBe(true);
    mockSessionUser.learnerProfileId = null;
  });
});
