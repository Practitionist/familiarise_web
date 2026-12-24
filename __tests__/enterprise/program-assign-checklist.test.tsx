/**
 * The Programs page's assign checklist lists exactly the people the assign route
 * accepts: active members with the learner persona, other than the viewer.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import OrgProgramsPage from "@/app/dashboard/organization/[orgId]/programs/page";
import { checkAssignee } from "@/lib/api/organizations/sponsor-seat";
import { MembersListQuerySchema } from "@/schemas/organizations";

// Next's React has `use`; the installed React 18 does not, so the page's params read is stubbed.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  use: () => ({ orgId: "org-1" }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true, canSponsor: true, canHost: false }),
  useRequireOrgAccess: () => ({ allowed: true }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-viewer" } } }),
}));

const member = (
  name: string,
  role: "OWNER" | "MAINTAINER" | "MANAGER" | "MEMBER",
  persona: "LEARNER" | "EXPERT" | null,
) => ({
  id: `m-${name}`,
  role,
  persona,
  status: "ACTIVE",
  user: { id: `u-${name}`, name, email: `${name}@example.invalid` },
});

const roster = [
  member("viewer", "OWNER", "LEARNER"),
  member("asha", "MEMBER", "LEARNER"),
  member("bilal", "MAINTAINER", "LEARNER"),
  member("chitra", "MEMBER", "EXPERT"),
  member("dev", "MANAGER", null),
  member("esha", "OWNER", null),
];

const program = {
  id: "p-1",
  contractId: "c-1",
  type: "LICENSED_SEAT",
  name: "Seats",
  status: "ACTIVE",
  coveredPlanTypes: ["CONSULTATION"],
  createdAt: "2026-01-01T00:00:00.000Z",
  licensedSeatConfig: {
    ratePerSeatPaise: 50_000,
    cycle: "MONTHLY",
    coveredEngagementsPerCycle: 4,
    overageBehavior: "BLOCK",
    overageSurchargeBps: null,
    priceCapPerEngagementPaise: null,
    maxOveragePerCyclePaise: null,
    activeSeatCount: 0,
  },
  creditPoolConfig: null,
  _count: { assignments: 0 },
  utilization: { activeAssignments: 0, engagementsUsed: 0, consumedPaise: 0 },
};

/** The members route's persona filter, read through its own query schema. */
function membersFor(url: string) {
  const query = MembersListQuerySchema.parse(
    Object.fromEntries(new URL(url, "http://localhost").searchParams),
  );
  return roster.filter(
    (m) =>
      !query.persona ||
      (m.persona !== null && query.persona.includes(m.persona)),
  );
}

beforeEach(() => {
  window.matchMedia = ((q: string) => ({
    matches: true,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  global.fetch = vi.fn(async (url: string) => {
    let data: unknown[] = [];
    if (url.includes("/members?")) data = membersFor(url);
    else if (url.endsWith("/programs")) data = [program];
    return { ok: true, json: async () => ({ data }) };
  }) as unknown as typeof fetch;
});

it("lists the members the assign route accepts, and nobody else", async () => {
  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OrgProgramsPage params={Promise.resolve({ orgId: "org-1" })} />
      </QueryClientProvider>,
    );
  });
  fireEvent.click(
    (await screen.findAllByRole("button", { name: /Manage/ }))[0],
  );
  await screen.findByText(/Select all unassigned/);

  const accepted = roster
    .filter((m) => checkAssignee(m, m.id, "m-viewer").ok)
    .map((m) => m.user.name);
  expect(accepted).toEqual(["asha", "bilal"]);
  const listed = roster
    .map((m) => m.user.name)
    .filter((name) => screen.queryByText(name) !== null);
  expect(listed).toEqual(accepted);
});
