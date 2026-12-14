/**
 * @jest-environment node
 */

/**
 * The Payouts page shows its Approvals tab under one gate: the viewer may
 * decide a proposal, and either a second admin exists or a proposal is open.
 */

const mockAdmins = jest.fn();
const mockOpenProposals = jest.fn();

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { count: (...a: unknown[]) => mockAdmins(...a) },
    opsActionProposal: { count: (...a: unknown[]) => mockOpenProposals(...a) },
  },
}));
jest.mock("../../components/dashboard/shared/PaymentsPage", () => ({
  PaymentsPage: () => null,
}));
jest.mock("../../components/dashboard/shared/RefundsPage", () => ({
  RefundsPage: () => null,
}));
jest.mock("../../components/dashboard/shared/DisputesPage", () => ({
  DisputesPage: () => null,
}));
jest.mock("../../components/dashboard/backoffice/payouts/PayoutsPage", () => ({
  PayoutsPage: () => null,
}));
jest.mock("../../components/dashboard/backoffice/money/AuditTab", () => ({
  AuditTab: () => null,
}));
jest.mock("../../lib/support/case-read", () => ({
  readAssignableOperators: async () => [],
}));

import { MoneyTabBody } from "../../components/dashboard/backoffice/money/MoneyTabBody";
import { PayoutsPage } from "../../components/dashboard/backoffice/payouts/PayoutsPage";
import {
  resolveBackofficeCapability,
  type BackofficeTree,
} from "../../lib/backoffice/capability";
import { approvalsShownTo } from "../../lib/backoffice/ops-proposals";

const NOW = new Date("2026-12-09T04:00:00.000Z");

function cap(role: "ADMIN" | "STAFF", tree: BackofficeTree) {
  const resolved = resolveBackofficeCapability(role, tree);
  if (!resolved) throw new Error(`${role} cannot open ${tree}`);
  return resolved;
}

const world = (admins: number, openProposals: number) => {
  mockAdmins.mockResolvedValue(admins);
  mockOpenProposals.mockResolvedValue(openProposals);
};

beforeEach(() => jest.clearAllMocks());

describe("approvalsShownTo", () => {
  it("is closed with one admin and no open proposal", async () => {
    world(1, 0);
    expect(await approvalsShownTo(cap("ADMIN", "admin"), NOW)).toBe(false);
  });

  it("opens once a second admin is active, without counting proposals", async () => {
    world(2, 0);
    expect(await approvalsShownTo(cap("ADMIN", "admin"), NOW)).toBe(true);
    expect(mockOpenProposals).not.toHaveBeenCalled();
  });

  it("opens for one admin while a proposal is still open", async () => {
    world(1, 1);
    expect(await approvalsShownTo(cap("ADMIN", "admin"), NOW)).toBe(true);
  });

  it("stays closed for a viewer who cannot decide a proposal, without a read", async () => {
    world(3, 2);
    expect(await approvalsShownTo(cap("STAFF", "staff"), NOW)).toBe(false);
    expect(await approvalsShownTo(cap("ADMIN", "staff"), NOW)).toBe(false);
    expect(mockAdmins).not.toHaveBeenCalled();
    expect(mockOpenProposals).not.toHaveBeenCalled();
  });
});

describe("the Payouts page", () => {
  const body = (role: "ADMIN" | "STAFF", tree: BackofficeTree) =>
    MoneyTabBody({
      tabKey: "payouts",
      cap: cap(role, tree),
      viewerId: "op-1",
      searchParams: {},
    });

  it("is told to leave Approvals out with one admin and no proposal", async () => {
    world(1, 0);
    const page = await body("ADMIN", "admin");
    expect(page?.type).toBe(PayoutsPage);
    expect(page?.props).toEqual({ viewerId: "op-1", showApprovals: false });
  });

  it("is told to show Approvals when the gate holds", async () => {
    world(2, 0);
    expect((await body("ADMIN", "admin"))?.props.showApprovals).toBe(true);
    world(1, 4);
    expect((await body("ADMIN", "admin"))?.props.showApprovals).toBe(true);
  });

  it("never shows Approvals in the staff tree", async () => {
    world(2, 4);
    expect((await body("STAFF", "staff"))?.props.showApprovals).toBe(false);
  });
});
