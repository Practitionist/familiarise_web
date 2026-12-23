/**
 * Display rules found in release QA: an unverified expert's Home offers no
 * share link that would 404, the organisation catalog's "Delivered by" picker
 * labels and blocks unverified experts, and a learner's Home in operator view
 * never claims "All caught up" for items the operator cannot read.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockSessionUser = vi.hoisted(() => ({
  id: "u_expert",
  role: "CONSULTANT",
  expertProfileId: "cp_expert",
  organizationMemberships: [],
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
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
vi.mock(
  "../../app/dashboard/organization/[orgId]/catalog/CatalogClient",
  () => ({
    CatalogClient: (props: { experts: unknown }) => (
      <pre data-testid="experts">{JSON.stringify(props.experts)}</pre>
    ),
  }),
);

import { ShareProfilePrompt } from "../../app/dashboard/consultant/[consultantId]/(features)/home/ThisMonthCard";
import HomeTab from "../../app/dashboard/consultee/[consulteeId]/(features)/home/HomeTab";
import OrgCatalogPage from "../../app/dashboard/organization/[orgId]/catalog/page";
import type { TConsulteeEventsResponse } from "../../types/consultee-events";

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
        <ShareProfilePrompt consultantId="cp_expert" />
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
    render(await OrgCatalogPage({ params: Promise.resolve({ orgId: "o1" }) }));
    expect(JSON.parse(screen.getByTestId("experts").textContent ?? "")).toEqual(
      [
        {
          expertProfileId: "cp_a",
          name: "Ananya Anderson",
          isVerified: true,
        },
        {
          expertProfileId: "cp_b",
          name: "b@example.com",
          isVerified: false,
        },
      ],
    );
  });
});

describe("Delivered by picker", () => {
  it("labels an unverified expert and will not let it be picked", async () => {
    const { CatalogClient } = (await vi.importActual<
      typeof import("../../app/dashboard/organization/[orgId]/catalog/CatalogClient")
    >(
      "../../app/dashboard/organization/[orgId]/catalog/CatalogClient",
    )) as typeof import("../../app/dashboard/organization/[orgId]/catalog/CatalogClient");
    window.HTMLElement.prototype.hasPointerCapture = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    mockFetch("VERIFIED");
    render(
      <QueryClientProvider client={client()}>
        <CatalogClient
          orgId="o1"
          experts={[
            { expertProfileId: "cp_a", name: "Ananya", isVerified: true },
            { expertProfileId: "cp_b", name: "Alex", isVerified: false },
          ]}
          materials={[]}
          materialsTotal={0}
          orgPlans={[]}
        />
      </QueryClientProvider>,
    );
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    const options = await screen.findAllByRole("option");
    const alex = options.find((o) => o.textContent?.includes("Alex"));
    expect(alex?.textContent).toContain("Waiting for verification");
    expect(alex).toHaveAttribute("aria-disabled", "true");
    const ananya = options.find((o) => o.textContent?.includes("Ananya"));
    expect(ananya?.textContent).not.toContain("Waiting for verification");
    expect(ananya).not.toHaveAttribute("aria-disabled", "true");
  });

  it("drops the creation links when the picked expert is no longer verified", async () => {
    const { CatalogClient } = (await vi.importActual<
      typeof import("../../app/dashboard/organization/[orgId]/catalog/CatalogClient")
    >(
      "../../app/dashboard/organization/[orgId]/catalog/CatalogClient",
    )) as typeof import("../../app/dashboard/organization/[orgId]/catalog/CatalogClient");
    mockFetch("VERIFIED");
    const page = (isVerified: boolean) => (
      <QueryClientProvider client={client()}>
        <CatalogClient
          orgId="o1"
          experts={[{ expertProfileId: "cp_a", name: "Ana", isVerified }]}
          materials={[]}
          materialsTotal={0}
          orgPlans={[]}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(page(true));
    expect(screen.getByRole("link", { name: /New webinar/ })).toHaveAttribute(
      "href",
      "/dashboard/organization/o1/catalog/webinar/new?expertId=cp_a",
    );
    rerender(page(false));
    expect(screen.queryByRole("link", { name: /New webinar/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /New class/ })).toBeNull();
  });

  it("does not preselect a lone unverified expert", async () => {
    const { CatalogClient } = (await vi.importActual<
      typeof import("../../app/dashboard/organization/[orgId]/catalog/CatalogClient")
    >(
      "../../app/dashboard/organization/[orgId]/catalog/CatalogClient",
    )) as typeof import("../../app/dashboard/organization/[orgId]/catalog/CatalogClient");
    mockFetch("VERIFIED");
    render(
      <QueryClientProvider client={client()}>
        <CatalogClient
          orgId="o1"
          experts={[
            { expertProfileId: "cp_b", name: "Alex", isVerified: false },
          ]}
          materials={[]}
          materialsTotal={0}
          orgPlans={[]}
        />
      </QueryClientProvider>,
    );
    expect(within(screen.getByRole("combobox")).queryByText("Alex")).toBeNull();
    expect(screen.getByText(/No expert is verified yet/)).toBeInTheDocument();
  });
});

const NO_EVENTS: TConsulteeEventsResponse = {
  trials: [],
  classes: [],
  webinars: [],
  consultations: [],
  subscriptions: [],
};

describe("learner Home empty state", () => {
  const renderHome = (viewerOwnsProfile: boolean) =>
    render(
      <QueryClientProvider client={client()}>
        <HomeTab
          learner={{ userId: "u_learner", name: "Daniel Brown", image: null }}
          viewerOwnsProfile={viewerOwnsProfile}
          eventsData={NO_EVENTS}
          consulteeId="cp_learner"
          viewerZone={{ zone: "Asia/Kolkata", own: viewerOwnsProfile }}
        />
      </QueryClientProvider>,
    );

  it("tells the learner they are caught up", async () => {
    mockFetch("VERIFIED");
    renderHome(true);
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
  });

  it("never says the learner is caught up in operator view", async () => {
    mockFetch("VERIFIED");
    renderHome(false);
    expect(
      await screen.findByText(/Items only Daniel Brown can see/),
    ).toBeInTheDocument();
    expect(screen.queryByText("All caught up")).toBeNull();
    expect(screen.queryByText(/waiting on you/)).toBeNull();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  });
});
