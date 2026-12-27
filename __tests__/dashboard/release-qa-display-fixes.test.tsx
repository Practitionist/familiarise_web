/**
 * Display rules found in release QA: an unverified expert's Home offers no
 * share link that would 404, adding an organisation's offering
 * never offers an unverified expert, and a learner's Home in operator view
 * never claims nothing is waiting for items the operator cannot read.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockSessionUser = vi.hoisted(() => ({
  id: "u_expert",
  role: "EXPERT",
  expertProfileId: "cp_expert",
  organizationMemberships: [],
}));
const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/dashboard/organization/o1/catalog",
  useSearchParams: () => new URLSearchParams(),
}));
let mockSessionPending = vi.hoisted(() => false);
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: mockSessionPending ? null : { user: mockSessionUser },
    isPending: mockSessionPending,
  }),
}));
vi.mock("../../lib/navigation/history", () => ({ replaceUrl: vi.fn() }));

const mockFindMany = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: { findMany: (...a: unknown[]) => mockFindMany(...a) },
    planMaterial: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    consultationPlan: { findMany: vi.fn().mockResolvedValue([]) },
    mentorshipPlan: { findMany: vi.fn().mockResolvedValue([]) },
    webinarPlan: { findMany: vi.fn().mockResolvedValue([]) },
    classPlan: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn().mockResolvedValue({ error: null }),
}));
import { ShareProfilePrompt } from "../../app/dashboard/expert/[expertId]/(features)/home/ThisMonthCard";
import HomeTab from "../../app/dashboard/learner/[learnerId]/(features)/home/HomeTab";
import { AddOffering } from "../../app/dashboard/organization/[orgId]/catalog/new/AddOffering";
import { readOrgExperts } from "../../app/dashboard/organization/[orgId]/catalog/offerings-access";
import type { TLearnerEventsResponse } from "../../types/learner-events";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  mockSessionPending = false;
});

function mockFetch(verificationStatus: string | "pending") {
  global.fetch = vi.fn((url: string) => {
    if (url.includes("/api/verification/status")) {
      if (verificationStatus === "pending") return new Promise(() => {});
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { verificationStatus } }),
      });
    }
    // Every other read stays unanswered, so only the standing under test decides.
    return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
  }) as unknown as typeof fetch;
}

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe("Share your page on an expert's Home", () => {
  const renderPrompt = () =>
    render(
      <QueryClientProvider client={client()}>
        <ShareProfilePrompt expertId="cp_expert" />
      </QueryClientProvider>,
    );

  it("offers no link to an expert who is still under review, and says when the page goes live", async () => {
    mockFetch("UNDER_REVIEW");
    renderPrompt();
    expect(
      await screen.findByText(
        /page goes live for learners once you are verified/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Copy link")).toBeNull();
    expect(screen.queryByText("Open")).toBeNull();
  });

  it("offers Copy link and Open to a verified expert", async () => {
    mockFetch("VERIFIED");
    renderPrompt();
    expect(await screen.findByText("Copy link")).toBeInTheDocument();
    expect(screen.getByText("Open")).toBeInTheDocument();
    expect(screen.queryByText(/once you are verified/)).toBeNull();
  });

  it("shows neither the links nor the note while the session itself is loading", () => {
    mockFetch("VERIFIED");
    mockSessionPending = true;
    renderPrompt();
    expect(screen.queryByText("Copy link")).toBeNull();
    expect(screen.queryByText("Open")).toBeNull();
  });

  it("shows neither the links nor the note while the standing is unknown", () => {
    mockFetch("pending");
    renderPrompt();
    expect(screen.queryByText("Copy link")).toBeNull();
    expect(screen.queryByText("Open")).toBeNull();
    expect(screen.queryByText(/once you are verified/)).toBeNull();
  });
});

describe("organisation catalog experts", () => {
  it("hands the client only a boolean for each member's verification", async () => {
    mockFindMany.mockResolvedValue([
      {
        expertProfileId: "cp_a",
        expertProfile: { verificationStatus: "VERIFIED" },
        user: { name: "Ananya Anderson", email: "a@example.com" },
      },
      {
        expertProfileId: "cp_b",
        expertProfile: { verificationStatus: "UNDER_REVIEW" },
        user: { name: null, email: "b@example.com" },
      },
    ]);
    expect(await readOrgExperts("o1")).toEqual([
      { id: "cp_a", name: "Ananya Anderson", checked: true },
      { id: "cp_b", name: "b@example.com", checked: false },
    ]);
  });
});

describe("who gives a new offering", () => {
  const ANANYA = { id: "cp_a", name: "Ananya", checked: true };
  const ALEX = { id: "cp_b", name: "Alex", checked: false };
  const page = (experts: (typeof ANANYA)[]) => (
    <AddOffering orgId="o1" orgName="Academy" experts={experts} sellsProducts />
  );

  it("never offers an expert who is still being checked, and says why", async () => {
    window.HTMLElement.prototype.hasPointerCapture = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    render(page([ANANYA, ALEX]));
    expect(screen.getByText(/Alex is still being checked/)).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Ananya"]);
  });

  it("goes on to the form with the only checked expert already chosen", () => {
    mockPush.mockClear();
    render(page([ANANYA]));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(mockPush).toHaveBeenCalledWith(
      "/dashboard/organization/o1/catalog/webinar/new?expertId=cp_a",
    );
  });

  it("forgets a chosen expert who can no longer be chosen", () => {
    const { rerender } = render(page([ANANYA]));
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    rerender(page([{ ...ANANYA, checked: false }]));
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("can't go on to a webinar without a checked expert, but can to a product", () => {
    mockPush.mockClear();
    render(page([ALEX]));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: /A product/ }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(mockPush).toHaveBeenCalledWith(
      "/dashboard/organization/o1/catalog/products/new",
    );
  });
});

const NO_EVENTS: TLearnerEventsResponse = {
  trials: [],
  classes: [],
  webinars: [],
  consultations: [],
  mentorships: [],
};

describe("learner Home empty state", () => {
  const renderHome = (viewerOwnsProfile: boolean) =>
    render(
      <QueryClientProvider client={client()}>
        <HomeTab
          learner={{ userId: "u_learner", name: "Daniel Brown", image: null }}
          viewerOwnsProfile={viewerOwnsProfile}
          eventsData={NO_EVENTS}
          learnerId="cp_learner"
          viewerZone={{ zone: "Asia/Kolkata", own: viewerOwnsProfile }}
        />
      </QueryClientProvider>,
    );

  /** Every read answers, with nothing in it. */
  const answerEmpty = () => {
    global.fetch = vi.fn((url: string) => {
      let body: unknown = { success: true, data: [] };
      if (url.includes("view=summary")) {
        body = { data: { spentThisMonth: [], creditBalancePaise: 0 } };
      } else if (url.includes("/documents")) {
        body = { groups: [], total: 0, page: 1, pageSize: 10 };
      } else if (url.includes("pending")) {
        body = {
          data: { pendingPayments: [], lapsedPayLinks: [], failedRefunds: [] },
        };
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => body });
    }) as unknown as typeof fetch;
  };

  it("never says nothing is waiting while a read is open or after one fails", async () => {
    mockFetch("VERIFIED");
    renderHome(true);
    expect(screen.queryByText(/Nothing is waiting/)).toBeNull();
    expect(
      await screen.findByText(/We couldn't check everything/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is waiting/)).toBeNull();
  });

  it("tells the learner nothing is waiting", async () => {
    answerEmpty();
    renderHome(true);
    expect(
      await screen.findByText("Nothing is waiting on you right now."),
    ).toBeInTheDocument();
  });

  it("never says nothing is waiting in operator view", async () => {
    answerEmpty();
    renderHome(false);
    expect(
      await screen.findByText(/Items only Daniel Brown can see/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/waiting on you/)).toBeNull();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  });
});
