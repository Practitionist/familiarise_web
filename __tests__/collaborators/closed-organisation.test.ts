/** @vitest-environment node */

// A deactivated organisation's plans lose their whole team: which rows are
// ended, in whose name, and that each deactivation door and the wind-down job
// asks for it. The ending itself is pinned in ending.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { matchesWhere, type Row, type Where } from "../fixtures/mem-db";

const world = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
const org = vi.hoisted(() => ({ status: "ACTIVE" }));
const orgTx = vi.hoisted(() => ({
  organization: {
    findUnique: async () => ({
      id: "org-1",
      slug: "acme",
      status: org.status,
      deletedAt: null,
      billingAccountId: "ba-1",
      billingAccount: { walletBalancePaise: 0 },
      _count: {
        contracts: 0,
        invoices: 0,
        purchaseOrders: 0,
        earnings: 0,
        payouts: 0,
      },
    }),
    findUniqueOrThrow: async () => ({
      id: "org-1",
      name: "Acme",
      slug: "acme",
      status: org.status,
      billingAccountId: "ba-1",
      _count: {
        contracts: 0,
        invoices: 0,
        purchaseOrders: 0,
        earnings: 0,
        payouts: 0,
      },
    }),
  },
  payment: { count: async () => 0 },
  digitalProduct: { count: async () => 0 },
  overageEvent: { count: async () => 0 },
  organizationInvoice: { count: async () => 0 },
  billingSubscription: {
    updateMany: async () => ({ count: 0 }),
    findFirst: async () => null,
  },
  opsActionLog: { create: async () => ({ id: "ops-1" }) },
}));
const mockEnd = vi.hoisted(() => vi.fn());
const mockAfter = vi.hoisted(() => vi.fn(async () => undefined));
const mockReport = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: unknown) => unknown) => fn(orgTx),
    collaborator: {
      findMany: async ({ where, take }: { where: Where; take: number }) =>
        world.rows.filter((r) => matchesWhere(r as Row, where)).slice(0, take),
    },
  },
}));
vi.mock("@/lib/collaborators/ending", () => ({
  endCollaboration: (...args: unknown[]) => mockEnd(...args),
  afterCollaborationEnded: mockAfter,
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));
vi.mock("@/lib/data/public-cache", () => ({ purgeOrgSurfaces: vi.fn() }));
vi.mock("@/lib/enterprise/licence-closing", () => ({
  assertLicenceBilled: vi.fn(),
  readUnbilledLicence: async () => ({ days: [], drafts: 0 }),
}));
vi.mock("@/lib/enterprise/org-deactivated-notice", () => ({
  stageOrgDeactivatedNotices: vi.fn(),
}));
vi.mock("@/lib/enterprise/transitions", () => ({
  IllegalTransitionError: class IllegalTransitionError extends Error {},
  transitionOrganization: async (_tx: unknown, args: { to: string }) => {
    org.status = args.to;
    for (const row of world.rows) {
      for (const plan of [row.webinarPlan, row.classPlan] as {
        organization: { id: string; status: string };
      }[]) {
        if (plan?.organization?.id === "org-1") {
          plan.organization.status = args.to;
        }
      }
    }
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin-1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
  requireOrgAccess: async () => ({
    error: null,
    member: { id: "mem-1", role: "OWNER", userId: "u-owner" },
    session: { user: { name: "Asha", email: "asha@example.com" } },
  }),
}));

import { NextRequest } from "next/server";
import { POST as verify } from "@/app/api/admin/organizations/[orgId]/verify/route";
import { DELETE } from "@/app/api/organizations/[orgId]/route";
import { endClosedOrganisationTeams } from "@/lib/collaborators/closed-organisation";

const planOf = (id: string, status: string) => ({
  organization: { id, status },
});
const row = (id: string, status: string, plan: Record<string, unknown>) => ({
  id,
  status,
  webinarPlan: null,
  classPlan: null,
  ...plan,
});

const endedIds = () =>
  mockEnd.mock.calls.map(([, args]) => args.collaboratorId as string);
const params = { params: Promise.resolve({ orgId: "org-1" }) };
const admin = (action: string) =>
  verify(
    new NextRequest("https://x.test/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, reason: "asked by the owner" }),
    }),
    params,
  );

beforeEach(() => {
  vi.clearAllMocks();
  org.status = "ACTIVE";
  world.rows = [
    row("c-1", "ACCEPTED", { webinarPlan: planOf("org-1", "ACTIVE") }),
    row("c-2", "PENDING", { classPlan: planOf("org-1", "ACTIVE") }),
    row("c-3", "WITHDRAWN", { classPlan: planOf("org-1", "ACTIVE") }),
    row("c-4", "ACCEPTED", { webinarPlan: planOf("org-2", "ACTIVE") }),
    row("c-5", "ACCEPTED", { webinarPlan: { organization: null } }),
  ];
  mockEnd.mockImplementation(async (_tx, args) => ({
    collaborator: { id: args.collaboratorId },
  }));
});

describe("deactivating an organisation", () => {
  it.each([
    ["the admin door", () => admin("DEACTIVATE")],
    [
      "the owner's delete",
      () => DELETE(new NextRequest("https://x.test/org"), params),
    ],
  ])(
    "from %s ends every invitation and team place on its plans, as the platform",
    async (_door, close) => {
      expect((await close()).status).toBe(200);
      await vi.waitFor(() => expect(mockAfter).toHaveBeenCalledTimes(2));
      expect(mockEnd.mock.calls.map(([, args]) => args)).toEqual(
        ["c-1", "c-2"].map((collaboratorId) => ({
          collaboratorId,
          to: "REMOVED",
          endedByUserId: null,
        })),
      );
      expect(mockReport).not.toHaveBeenCalled();
    },
  );

  it("suspending one ends nothing", async () => {
    expect((await admin("SUSPEND")).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockEnd).not.toHaveBeenCalled();
  });
});

describe("the sweep over every deactivated organisation", () => {
  const failures = { add: vi.fn() };
  beforeEach(() => {
    world.rows = [
      row("c-1", "ACCEPTED", { webinarPlan: planOf("org-1", "DEACTIVATED") }),
      row("c-2", "PENDING", { classPlan: planOf("org-2", "DEACTIVATED") }),
      row("c-3", "ACCEPTED", { classPlan: planOf("org-3", "SUSPENDED") }),
    ];
  });

  it("goes on past a row that failed and says what is left", async () => {
    mockEnd.mockRejectedValueOnce(new Error("db timeout"));
    await expect(
      endClosedOrganisationTeams({ outOfTime: () => false, failures }),
    ).resolves.toEqual({ ended: 1, failed: 1, hasMore: false });
    expect(endedIds()).toEqual(["c-1", "c-2"]);
    expect(failures.add).toHaveBeenCalledTimes(1);
  });

  it("starts no row past its time", async () => {
    await expect(
      endClosedOrganisationTeams({ outOfTime: () => true, failures }),
    ).resolves.toEqual({ ended: 0, failed: 0, hasMore: true });
    expect(mockEnd).not.toHaveBeenCalled();
  });
});
