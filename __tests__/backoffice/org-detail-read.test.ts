/**
 * @vitest-environment node
 */

/**
 * The organisation page's reads: the header and Overview are one joined
 * statement naming the owner and the counts, each list tab reads the ten
 * newest rows in one statement, and the section route gates, validates and reports.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";

const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));

const mockViewer: { role: "ADMIN" | "STAFF" } = vi.hoisted(() => ({
  role: "ADMIN",
}));
const mockGate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async (surface: BackofficeSurface) => {
    mockGate(surface);
    return (
      await vi.importActual<
        typeof import("../../lib/auth/backoffice-permissions")
      >("../../lib/auth/backoffice-permissions")
    ).hasBackofficePermission(mockViewer.role, surface)
      ? { session: { user: { id: "op-1", role: mockViewer.role } } }
      : {
          error: (
            await vi.importActual<typeof import("next/server")>("next/server")
          ).NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
        };
  },
}));

const mockDb = vi.hoisted(() => ({
  organization: { findUnique: vi.fn() },
  ssoProvider: { findMany: vi.fn() },
  orgDomainClaim: { findMany: vi.fn() },
  orgMembership: { findMany: vi.fn() },
  appointment: { findMany: vi.fn() },
  organizationInvoice: { findMany: vi.fn() },
  creditNote: { findMany: vi.fn(), groupBy: vi.fn() },
  organizationInvoiceReceipt: { groupBy: vi.fn() },
  invoiceCreditUse: { findMany: vi.fn() },
  payment: { findMany: vi.fn() },
  organizationPayout: { findMany: vi.fn() },
  contract: { findMany: vi.fn() },
  ledgerEntry: { findMany: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
const mockFrozen = vi.hoisted(() => vi.fn());
// Pinned on Postgres with the pages that show it.
vi.mock("../../lib/payments/billing/invoice-balance", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/billing/invoice-balance")
  >("../../lib/payments/billing/invoice-balance")),
  readCreditedSettlements: async () => new Map(),
}));
vi.mock("../../lib/payments/wallet-freeze", () => ({
  isWalletFrozen: (...args: unknown[]) => mockFrozen(...args),
}));

import { GET } from "../../app/api/admin/organizations/[orgId]/sections/[section]/route";
import { readOrgDetail } from "../../lib/backoffice/org-detail";
import {
  ORG_SECTIONS,
  ORG_SECTION_SCHEMAS,
  type OrgSection,
} from "../../lib/backoffice/org-detail-schemas";
import { ORG_OWNER_WHERE } from "../../lib/backoffice/org-list";
import { readOrgSection } from "../../lib/backoffice/org-sections";
import { OVERDUE_ORG_INVOICE_WHERE } from "../../lib/backoffice/queue-predicates";

const ORG_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const AT = new Date("2026-11-16T09:15:00.000Z");
const person = { id: "u-1", name: "Rhea Mehta", email: "rhea@acme.test" };
const newestFirst = [{ createdAt: "desc" }, { id: "asc" }];

const orgRow = (over: Record<string, unknown> = {}) => ({
  id: ORG_ID,
  name: "Acme Learning",
  slug: "acme",
  status: "ACTIVE",
  canSponsor: true,
  canHost: false,
  requiresPO: false,
  paymentTermsDays: 30,
  billingEmail: "billing@acme.test",
  verificationReason: null,
  verificationSubmittedAt: AT,
  verificationRejectedAt: null,
  createdAt: AT,
  taxInfo: null,
  kybVerification: null,
  billingAccount: {
    id: "ba-1",
    fundingSource: "WALLET",
    walletBalancePaise: 1_200_000,
  },
  ssoSettings: null,
  orgMemberships: [{ user: { ...person, role: "USER" } }],
  _count: { orgMemberships: 42, contracts: 3, invoices: 1 },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockViewer.role = "ADMIN";
  mockDb.creditNote.findMany.mockResolvedValue([]);
  mockDb.creditNote.groupBy.mockResolvedValue([]);
  mockDb.organizationInvoiceReceipt.groupBy.mockResolvedValue([]);
  // The invoice before it paid ₹5,000.00 of inv-1 with its credit.
  mockDb.invoiceCreditUse.findMany.mockResolvedValue([
    {
      amountPaise: 500_000,
      targetInvoiceId: "inv-1",
      sourceInvoiceId: "inv-0",
      sourceInvoice: { id: "inv-0", invoiceNumber: "ACME/26-27/0006" },
      targetInvoice: { id: "inv-1", invoiceNumber: "ACME/26-27/0007" },
    },
  ]);
  mockDb.organization.findUnique.mockResolvedValue(orgRow());
  mockDb.ssoProvider.findMany.mockResolvedValue([]);
  mockDb.orgDomainClaim.findMany.mockResolvedValue([]);
  // Nothing a lost dispute left owed.
  mockDb.ledgerEntry.findMany.mockResolvedValue([]);
  mockFrozen.mockResolvedValue(false);
});

describe("readOrgDetail", () => {
  it("reads the organisation, its owner and its counts in one joined statement", async () => {
    await readOrgDetail(ORG_ID);
    expect(mockDb.organization.findUnique).toHaveBeenCalledTimes(1);
    const args = mockDb.organization.findUnique.mock.calls[0][0];
    expect(args.relationLoadStrategy).toBe("join");
    expect(args.where).toEqual({ id: ORG_ID });
    expect(args.select.orgMemberships).toMatchObject({
      where: ORG_OWNER_WHERE,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 1,
    });
    expect(args.select._count.select).toEqual({
      orgMemberships: true,
      contracts: true,
      invoices: { where: OVERDUE_ORG_INVOICE_WHERE },
    });
  });

  it("names the owner, the wallet balance as a number, and the counts behind the tab labels", async () => {
    const org = await readOrgDetail(ORG_ID);
    expect(org).toMatchObject({
      id: ORG_ID,
      owner: { ...person, role: "USER" },
      billingAccount: {
        id: "ba-1",
        fundingSource: "WALLET",
        currency: "INR",
        walletBalancePaise: 1_200_000,
      },
      counts: { members: 42, contracts: 3, overdueInvoices: 1 },
      walletFrozen: false,
    });
    expect(org).not.toHaveProperty("orgMemberships");
    expect(org).not.toHaveProperty("_count");
  });

  it("has no owner, and asks for no freeze, for an organisation with neither", async () => {
    mockDb.organization.findUnique.mockResolvedValue(
      orgRow({ orgMemberships: [], billingAccount: null }),
    );
    const org = await readOrgDetail(ORG_ID);
    expect(org).toMatchObject({
      owner: null,
      billingAccount: null,
      walletFrozen: false,
    });
    expect(mockFrozen).not.toHaveBeenCalled();
  });

  it("says the wallet is frozen when its billing account is", async () => {
    mockFrozen.mockResolvedValue(true);
    const org = await readOrgDetail(ORG_ID);
    expect(mockFrozen).toHaveBeenCalledWith(mockDb, "ba-1");
    expect(org?.walletFrozen).toBe(true);
  });

  it("answers null for an organisation that does not exist, reading nothing else", async () => {
    mockDb.organization.findUnique.mockResolvedValue(null);
    await expect(readOrgDetail(ORG_ID)).resolves.toBeNull();
    expect(mockDb.ssoProvider.findMany).not.toHaveBeenCalled();
  });
});

/** Each section's model, one row as its select returns it, and what the tab reads of it. */
const SECTION_CASES: {
  section: OrgSection;
  model: Exclude<
    keyof typeof mockDb,
    "organization" | "organizationInvoiceReceipt"
  >;
  where: Record<string, unknown>;
  joined: boolean;
  row: Record<string, unknown>;
  sends: Record<string, unknown>;
}[] = [
  {
    section: "members",
    model: "orgMembership",
    where: { organizationId: ORG_ID },
    joined: true,
    row: {
      id: "m-1",
      role: "MANAGER",
      status: "ACTIVE",
      createdAt: AT,
      user: person,
    },
    sends: {
      id: "m-1",
      role: "MANAGER",
      status: "ACTIVE",
      joinedAt: AT.toISOString(),
      user: person,
    },
  },
  {
    section: "bookings",
    model: "appointment",
    where: { organizationId: ORG_ID, deletedAt: null },
    joined: true,
    row: {
      id: "appt-1",
      appointmentType: "WEBINAR",
      consultation: null,
      mentorship: null,
      webinar: { webinarPlan: { title: "Team onboarding" } },
      class: null,
      trial: null,
      createdAt: AT,
      occurrences: [{ startsAt: AT }],
    },
    sends: {
      id: "appt-1",
      title: "Team onboarding",
      type: "WEBINAR",
      bookedAt: AT.toISOString(),
      sessionAt: AT.toISOString(),
    },
  },
  {
    section: "invoices",
    model: "organizationInvoice",
    where: { organizationId: ORG_ID },
    joined: false,
    row: {
      id: "inv-1",
      invoiceNumber: "ACME/26-27/0007",
      status: "OVERDUE",
      totalPaise: 1_800_000,
      issuedAt: AT,
      dueDate: AT,
    },
    sends: {
      id: "inv-1",
      invoiceNumber: "ACME/26-27/0007",
      status: "OVERDUE",
      totalPaise: 1_800_000,
      outstandingPaise: 1_300_000,
      settledByCreditNote: false,
      creditTaken: [
        {
          invoiceId: "inv-0",
          invoiceNumber: "ACME/26-27/0006",
          amountPaise: 500_000,
        },
      ],
      creditSent: [],
      currency: "INR",
      issuedAt: AT.toISOString(),
      dueDate: AT.toISOString(),
    },
  },
  {
    section: "payments",
    model: "payment",
    where: { organizationId: ORG_ID },
    joined: true,
    row: {
      id: "pay-1",
      amountPaise: 250_000,
      paymentStatus: "SUCCEEDED",
      createdAt: AT,
      user: person,
    },
    sends: {
      id: "pay-1",
      amountPaise: 250_000,
      currency: "INR",
      paymentStatus: "SUCCEEDED",
      createdAt: AT.toISOString(),
      payer: person,
    },
  },
  {
    section: "payouts",
    model: "organizationPayout",
    where: { organizationId: ORG_ID },
    joined: false,
    row: {
      id: "po-1",
      amountPaise: 900_000,
      status: "COMPLETED",
      periodStart: AT,
      periodEnd: AT,
      createdAt: AT,
      processedAt: null,
    },
    sends: {
      id: "po-1",
      amountPaise: 900_000,
      currency: "INR",
      status: "COMPLETED",
      periodStart: AT.toISOString(),
      periodEnd: AT.toISOString(),
      createdAt: AT.toISOString(),
      processedAt: null,
    },
  },
  {
    section: "contracts",
    model: "contract",
    where: { organizationId: ORG_ID },
    joined: false,
    row: {
      id: "c-1",
      status: "ACTIVE",
      effectiveFrom: AT,
      effectiveTo: null,
      signedAt: AT,
      autoRenew: true,
      paymentTermsDays: 45,
    },
    sends: {
      id: "c-1",
      status: "ACTIVE",
      effectiveFrom: AT.toISOString(),
      effectiveTo: null,
      signedAt: AT.toISOString(),
      autoRenew: true,
      paymentTermsDays: 45,
    },
  },
];

describe("readOrgSection", () => {
  it("has a reader for every section", () => {
    expect(SECTION_CASES.map((c) => c.section)).toEqual([...ORG_SECTIONS]);
  });

  it.each(SECTION_CASES)(
    "$section reads its rows in one statement: the organisation's ten newest rows, with an id tie-break",
    async ({ section, model, where, joined, row, sends }) => {
      const read = mockDb[model].findMany;
      read.mockResolvedValue([row]);

      const body = await readOrgSection(ORG_ID, section);

      expect(read).toHaveBeenCalledTimes(1);
      const args = read.mock.calls[0][0];
      expect(args.where).toEqual(where);
      expect(args.orderBy).toEqual(newestFirst);
      expect(args.take).toBe(10);
      // A read that crosses a relation loads it in the same statement.
      expect(args.relationLoadStrategy).toBe(joined ? "join" : undefined);
      expect(body).toEqual({ rows: [sends] });
      expect(ORG_SECTION_SCHEMAS[section].parse(body)).toEqual(body);
    },
  );

  it("a booking with no session left says so, and reads only its first live session", async () => {
    mockDb.appointment.findMany.mockResolvedValue([
      { ...SECTION_CASES[1].row, occurrences: [] },
    ]);
    const body = await readOrgSection(ORG_ID, "bookings");
    expect(body.rows[0].sessionAt).toBeNull();
    expect(
      mockDb.appointment.findMany.mock.calls[0][0].select.occurrences,
    ).toMatchObject({
      where: { deletedAt: null },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      take: 1,
    });
  });
});

describe("GET /api/admin/organizations/[orgId]/sections/[section]", () => {
  const call = (section: string, orgId = ORG_ID) =>
    GET(
      new NextRequest(
        `http://test/api/admin/organizations/${orgId}/sections/${section}`,
      ),
      { params: Promise.resolve({ orgId, section }) },
    );

  beforeEach(() => {
    for (const { model } of SECTION_CASES) {
      mockDb[model].findMany.mockResolvedValue([]);
    }
    mockDb.organization.findUnique.mockResolvedValue({ id: ORG_ID });
  });

  it.each([...ORG_SECTIONS])(
    "%s answers 404 for an organisation that does not exist",
    async (section) => {
      mockDb.organization.findUnique.mockResolvedValue(null);
      const res = await call(section);
      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({
        error: "Not found",
        code: "NOT_FOUND",
      });
      expect(mockDb.organization.findUnique).toHaveBeenCalledWith({
        where: { id: ORG_ID },
        select: { id: true },
      });
    },
  );

  it("does not check the organisation again when the tab has rows", async () => {
    mockDb.organization.findUnique.mockClear();
    mockDb.orgMembership.findMany.mockResolvedValue([
      {
        id: "m-1",
        role: "OWNER",
        status: "ACTIVE",
        createdAt: AT,
        user: person,
      },
    ]);
    const res = await call("members");
    expect(res.status).toBe(200);
    expect(mockDb.organization.findUnique).not.toHaveBeenCalled();
  });

  it.each([...ORG_SECTIONS])(
    "%s asks for organizations.manage and answers its rows uncached",
    async (section) => {
      const res = await call(section);
      expect(mockGate).toHaveBeenLastCalledWith("organizations.manage");
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      await expect(res.json()).resolves.toEqual({ rows: [] });
    },
  );

  it("refuses staff before anything is read", async () => {
    mockViewer.role = "STAFF";
    expect((await call("members")).status).toBe(403);
    expect(mockDb.orgMembership.findMany).not.toHaveBeenCalled();
  });

  it("answers 404 for a section it does not have, without reading", async () => {
    expect((await call("notes")).status).toBe(404);
    for (const { model } of SECTION_CASES) {
      expect(mockDb[model].findMany).not.toHaveBeenCalled();
    }
  });

  it("answers 404 for text that is not an id, never comparing it to the id column", async () => {
    expect((await call("members", "not an id")).status).toBe(404);
    expect(mockDb.orgMembership.findMany).not.toHaveBeenCalled();
  });

  it("answers 500 with the section's own words when the read fails, and reports it once", async () => {
    mockDb.payment.findMany.mockRejectedValue(new Error("db down"));
    const res = await call("payments");
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({
      error: "This section could not load.",
    });
    expect(mockReport).toHaveBeenCalledTimes(1);
  });
});
