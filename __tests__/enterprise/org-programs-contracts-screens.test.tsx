/**
 * Each button on a program's and a contract's page shows only for a role the
 * routes accept, an ended or suspended case offers no change, and overlapping
 * coverage is created only when the person says so.
 */
import type { ComponentType } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OrgRole } from "@prisma/client";

import ContractPage from "@/app/dashboard/organization/[orgId]/contracts/[contractId]/page";
import ProgramPage from "@/app/dashboard/organization/[orgId]/programs/[programId]/page";
import NewProgramPage from "@/app/dashboard/organization/[orgId]/programs/new/page";
import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";

const viewer = vi.hoisted(() => ({
  role: "OWNER" as OrgRole,
  active: true,
}));

// Next's React has `use`; the installed React 18 does not, so the page's params read is stubbed.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  use: () => ({ orgId: "org-1", programId: "p-1", contractId: "c-1" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({
    can: (surface: OrgSurface) =>
      hasOrgPermission({ role: viewer.role }, surface),
    orgActive: viewer.active,
    fundingSource: "INVOICE",
    requiresPO: false,
    orgName: "Acme",
  }),
  useRequireOrgAccess: () => ({ allowed: true }),
}));

const contract = {
  id: "c-1",
  status: "ACTIVE",
  effectiveFrom: "2026-01-01T00:00:00.000Z",
  effectiveTo: "2099-01-01T00:00:00.000Z",
  paymentTermsDays: 30,
  autoRenew: false,
  signedAt: "2026-01-01T00:00:00.000Z",
  billingAccount: { fundingSource: "INVOICE" },
  purchaseOrder: null,
  subscription: null,
  programs: [],
  locked: true,
};

const program = {
  id: "p-1",
  contractId: "c-1",
  type: "LICENSED_SEAT",
  name: "Coaching",
  status: "ACTIVE",
  coveredPlanTypes: ["CONSULTATION"],
  createdAt: "2026-01-01T00:00:00.000Z",
  licensedSeatConfig: {
    ratePerSeatPaise: 500_000,
    cycle: "MONTHLY",
    coveredEngagementsPerCycle: 2,
    overageBehavior: "BLOCK",
    overageSurchargeBps: null,
    priceCapPerEngagementPaise: null,
    maxOveragePerCyclePaise: null,
  },
  creditPoolConfig: null,
  _count: { assignments: 1 },
  locked: true,
  contract,
};

const posted: { url: string; body: Record<string, unknown> }[] = [];

beforeEach(() => {
  viewer.role = "OWNER";
  viewer.active = true;
  posted.length = 0;
  // Radix measures its controls; jsdom has no observer and no viewport.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((q: string) => ({
    matches: true,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const json = (body: unknown, status = 200) => ({
      ok: status < 300,
      status,
      json: async () => body,
    });
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posted.push({ url, body });
      return json({ program: { id: "p-2" } }, 201);
    }
    if (url.endsWith("/programs/p-1")) return json({ program });
    if (url.endsWith("/assignments")) return json({ data: [] });
    if (url.endsWith("includeArchived=true")) return json({ data: [program] });
    if (url.endsWith("/contracts/c-1")) {
      return json({
        contract,
        blockers: { livePlaces: 0, unpaidInvoices: 0 },
      });
    }
    if (url.includes("/contracts")) return json({ data: [contract] });
    return json({ rows: [] });
  }) as unknown as typeof fetch;
});

type Page = ComponentType<{
  params: Promise<{ orgId: string; programId: string; contractId: string }>;
}>;

async function show(Page: Page) {
  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page
          params={Promise.resolve({
            orgId: "org-1",
            programId: "p-1",
            contractId: "c-1",
          })}
        />
      </QueryClientProvider>,
    );
  });
  await screen.findByRole("heading", { level: 1 });
}

const offered = () => ({
  add: screen.queryByRole("link", { name: "Add people" }) !== null,
  change: screen.queryByRole("link", { name: "Change" }) !== null,
  more: screen.queryByRole("button", { name: "More actions" }) !== null,
});

it.each([
  ["OWNER", { add: true, change: true, more: true }],
  ["MAINTAINER", { add: true, change: true, more: true }],
  ["MANAGER", { add: true, change: false, more: false }],
  ["BILLING_ADMIN", { add: false, change: false, more: false }],
] as const)("offers %s only what the routes accept", async (role, expected) => {
  viewer.role = role;
  await show(ProgramPage);
  await screen.findByText("Rules");
  expect(offered()).toEqual(expected);
});

it("offers no change while the organisation is not active", async () => {
  viewer.active = false;
  await show(ProgramPage);
  await screen.findByText("Rules");
  expect(offered()).toEqual({ add: false, change: false, more: false });
});

it.each([
  ["OWNER", true],
  ["MAINTAINER", false],
  ["BILLING_ADMIN", false],
] as const)("lets only an owner change a contract: %s", async (role, can) => {
  viewer.role = role;
  await show(ContractPage);
  await screen.findByText("Terms");
  expect(screen.queryByRole("link", { name: "Renew or change" }) !== null).toBe(
    can,
  );
  expect(screen.queryByRole("switch") !== null).toBe(can);
});

it("creates an overlapping program only on Create it anyway", async () => {
  await show(NewProgramPage);
  fireEvent.change(await screen.findByLabelText("Name"), {
    target: { value: "Second coaching" },
  });
  // Invoice funding starts on "the organisation pays", which needs a ceiling.
  fireEvent.click(screen.getByRole("radio", { name: /Stop there/ }));
  const anyway = await screen.findByRole("button", {
    name: "Create it anyway",
  });
  expect(screen.getByText(/Coaching already covers one-to-one/)).toBeTruthy();
  fireEvent.click(anyway);
  await waitFor(() => expect(posted).toHaveLength(1));
  expect(posted[0].body).toMatchObject({
    name: "Second coaching",
    contractId: "c-1",
    forceOverlap: true,
  });
});
