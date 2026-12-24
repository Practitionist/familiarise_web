/**
 * @vitest-environment node
 */

/**
 * GET /api/admin/organizations: what the search matches, the Needs action
 * view's where and the reason each of its rows carries, and that only that
 * view reads the wallet freezes.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "ADMIN" } },
  }),
}));

const mockOrg = vi.hoisted(() => ({ count: vi.fn(), findMany: vi.fn() }));
const mockEvents = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    get organization() {
      return mockOrg;
    },
    get systemEvent() {
      return mockEvents;
    },
  },
}));

import { GET } from "../../app/api/admin/organizations/route";
import {
  ORG_OWNER_WHERE,
  PENDING_SSO_PROVIDER_WHERE,
  orgNeedsActionReasons,
  orgNeedsActionWhere,
} from "../../lib/backoffice/org-list";
import { organizationListPageSchema } from "../../lib/backoffice/people-list-schemas";
import {
  ORG_AWAITING_VERIFICATION_WHERE,
  OVERDUE_ORG_INVOICE_WHERE,
} from "../../lib/backoffice/queue-predicates";
import {
  ORG_NEEDS_ACTION_REASON,
  ORG_NEEDS_ACTION_REASONS,
} from "../../lib/labels/backoffice-labels";

const AT = new Date("2026-11-16T09:15:00.000Z");

/** A row as the list's select returns it. */
function row(over: Record<string, unknown> = {}) {
  return {
    id: "org-1",
    name: "Acme Learning",
    slug: "acme",
    status: "ACTIVE",
    billingEmail: "billing@acme.test",
    createdAt: AT,
    verificationRejectedAt: null,
    billingAccount: {
      id: "ba-1",
      fundingSource: "WALLET",
      walletBalancePaise: 1_200_000,
    },
    orgMemberships: [
      {
        user: { id: "u-1", name: "Rhea Mehta", email: "rhea@acme.test" },
      },
    ],
    appointments: [{ createdAt: AT }],
    ssoProviders: [],
    _count: { orgMemberships: 42, invoices: 0 },
    ...over,
  };
}

const call = (query = "") =>
  GET(new NextRequest(`http://test/api/admin/organizations${query}`));

const whereOf = () => mockOrg.findMany.mock.calls[0][0].where;
const contains = (value: string) => ({ contains: value, mode: "insensitive" });

beforeEach(() => {
  vi.clearAllMocks();
  mockOrg.count.mockResolvedValue(1);
  mockOrg.findMany.mockResolvedValue([row()]);
  mockEvents.findMany.mockResolvedValue([]);
});

describe("search", () => {
  it("matches the name, slug, billing email, a claimed domain, the GSTIN and an owner's email", async () => {
    await call("?search=%20acme%20");
    expect(whereOf()).toEqual({
      AND: [
        {},
        {
          OR: [
            { name: contains("acme") },
            { slug: contains("acme") },
            { billingEmail: contains("acme") },
            { domainClaims: { some: { domain: contains("acme") } } },
            { taxInfo: { is: { gstin: contains("acme") } } },
            {
              orgMemberships: {
                some: {
                  role: "OWNER",
                  status: "ACTIVE",
                  user: { email: contains("acme") },
                },
              },
            },
          ],
        },
      ],
    });
    // The count and the page read the same where.
    expect(mockOrg.count.mock.calls[0][0].where).toEqual(whereOf());
  });

  it("adds no search clause without a search", async () => {
    await call();
    expect(whereOf()).toEqual({ AND: [{}] });
  });

  it("combines with the status filter", async () => {
    await call("?status=SUSPENDED&search=acme");
    expect(whereOf().AND[0]).toEqual({ status: "SUSPENDED" });
    expect(whereOf().AND).toHaveLength(2);
  });
});

describe("the list read", () => {
  it("is one joined statement per page, ordered with an id tie-break, naming the owner and the latest booking", async () => {
    await call();
    const args = mockOrg.findMany.mock.calls[0][0];
    expect(args.relationLoadStrategy).toBe("join");
    expect(args.orderBy).toEqual([
      { status: "asc" },
      { createdAt: "desc" },
      { id: "asc" },
    ]);
    expect(args.select.orgMemberships).toMatchObject({
      where: ORG_OWNER_WHERE,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 1,
    });
    expect(args.select.appointments).toMatchObject({
      where: { deletedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 1,
    });
    expect(args.select.ssoProviders.where).toEqual(PENDING_SSO_PROVIDER_WHERE);
    expect(args.select._count.select.invoices.where).toEqual(
      OVERDUE_ORG_INVOICE_WHERE,
    );
    // The capability flags behind the old "Can" column are no longer read.
    expect(args.select).not.toHaveProperty("canSponsor");
    expect(args.select).not.toHaveProperty("canHost");
  });

  it("sends rows the screen's schema parses: owner, funding, wallet balance as a number, last booking", async () => {
    const res = await call();
    const body = organizationListPageSchema.parse(await res.json());
    expect(body.data[0]).toMatchObject({
      id: "org-1",
      owner: { id: "u-1", name: "Rhea Mehta", email: "rhea@acme.test" },
      billingAccount: {
        id: "ba-1",
        fundingSource: "WALLET",
        currency: "INR",
        walletBalancePaise: 1_200_000,
      },
      lastBookingAt: AT.toISOString(),
      awaitingVerification: false,
      _count: { orgMemberships: 42 },
      needsAction: null,
    });
    expect(body.pagination).toEqual({ total: 1, page: 1, limit: 25, pages: 1 });
  });

  it("sends an organisation with no owner, billing account or booking as such", async () => {
    mockOrg.findMany.mockResolvedValue([
      row({ billingAccount: null, orgMemberships: [], appointments: [] }),
    ]);
    const body = organizationListPageSchema.parse(await (await call()).json());
    expect(body.data[0]).toMatchObject({
      owner: null,
      billingAccount: null,
      lastBookingAt: null,
    });
  });

  it("marks a row that also waits on the Verification page, by that page's own predicate", async () => {
    // The row-side mirror in lib/backoffice/org-list.ts follows this shape.
    expect(ORG_AWAITING_VERIFICATION_WHERE).toEqual({
      status: "PENDING_VERIFICATION",
      verificationRejectedAt: null,
    });
    mockOrg.findMany.mockResolvedValue([
      row({ id: "a", status: "PENDING_VERIFICATION" }),
      row({
        id: "b",
        status: "PENDING_VERIFICATION",
        verificationRejectedAt: AT,
      }),
      row({ id: "c" }),
    ]);
    const body = organizationListPageSchema.parse(await (await call()).json());
    expect(body.data.map((o) => o.awaitingVerification)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("does not read the wallet freezes outside the Needs action view", async () => {
    await call();
    await call("?queue=verification");
    expect(mockEvents.findMany).not.toHaveBeenCalled();
  });
});

describe("the verification queue", () => {
  it("is the Verification page's predicate, and ignores a status or a view beside it", async () => {
    await call("?queue=verification&status=ACTIVE&view=needs-action");
    expect(whereOf()).toEqual({ AND: [ORG_AWAITING_VERIFICATION_WHERE] });
    expect(mockEvents.findMany).not.toHaveBeenCalled();
  });
});

describe("the Needs action view", () => {
  const frozenEvents = [
    {
      correlationId: "wallet-freeze:0193a8b2-0000-7000-8000-000000000ba9",
      category: "WALLET_FREEZE",
    },
  ];

  it("is an SSO provider to approve, an overdue invoice, or a frozen wallet", () => {
    expect(
      orgNeedsActionWhere(["0193a8b2-0000-7000-8000-000000000ba9"]),
    ).toEqual({
      OR: [
        { ssoProviders: { some: { domainVerified: false } } },
        { invoices: { some: OVERDUE_ORG_INVOICE_WHERE } },
        { billingAccountId: { in: ["0193a8b2-0000-7000-8000-000000000ba9"] } },
      ],
    });
  });

  it("names no billing account when no wallet is frozen", () => {
    expect(orgNeedsActionWhere([])).toEqual({
      OR: [
        { ssoProviders: { some: { domainVerified: false } } },
        { invoices: { some: OVERDUE_ORG_INVOICE_WHERE } },
      ],
    });
  });

  it("reads the frozen wallets once and lists by that where, under the search and status", async () => {
    mockEvents.findMany.mockResolvedValue(frozenEvents);
    await call("?view=needs-action&status=ACTIVE&search=acme");
    expect(mockEvents.findMany).toHaveBeenCalledTimes(1);
    expect(whereOf().AND[0]).toEqual({
      status: "ACTIVE",
      ...orgNeedsActionWhere(["0193a8b2-0000-7000-8000-000000000ba9"]),
    });
    expect(whereOf().AND).toHaveLength(2);
    expect(mockOrg.count.mock.calls[0][0].where).toEqual(whereOf());
  });

  const pending = {
    providerId: "oidc-acme",
    issuer: "https://idp.acme.test",
    domain: "acme.test,acme.example",
  };
  const cases: [string, Record<string, unknown>, string[]][] = [
    [
      "an SSO provider waiting for approval",
      { ssoProviders: [pending] },
      ["SSO_APPROVAL"],
    ],
    [
      "a frozen wallet",
      {
        billingAccount: {
          id: "0193a8b2-0000-7000-8000-000000000ba9",
          fundingSource: "WALLET",
          walletBalancePaise: 0,
        },
      },
      ["WALLET_FROZEN"],
    ],
    [
      "an overdue invoice",
      { _count: { orgMemberships: 3, invoices: 2 } },
      ["INVOICE_OVERDUE"],
    ],
    [
      "all three at once",
      {
        ssoProviders: [pending],
        billingAccount: {
          id: "0193a8b2-0000-7000-8000-000000000ba9",
          fundingSource: "WALLET",
          walletBalancePaise: 0,
        },
        _count: { orgMemberships: 3, invoices: 1 },
      },
      ["SSO_APPROVAL", "WALLET_FROZEN", "INVOICE_OVERDUE"],
    ],
  ];

  it.each(cases)(
    "says why a row is there: %s",
    async (_name, over, reasons) => {
      mockEvents.findMany.mockResolvedValue(frozenEvents);
      mockOrg.findMany.mockResolvedValue([row(over)]);
      const res = await call("?view=needs-action");
      const body = organizationListPageSchema.parse(await res.json());
      expect(body.data[0].needsAction?.reasons).toEqual(reasons);
    },
  );

  it("carries each pending provider with its domains, and how many invoices are overdue", async () => {
    mockOrg.findMany.mockResolvedValue([
      row({
        ssoProviders: [pending],
        _count: { orgMemberships: 3, invoices: 2 },
      }),
    ]);
    const res = await call("?view=needs-action");
    const body = organizationListPageSchema.parse(await res.json());
    expect(body.data[0].needsAction).toEqual({
      reasons: ["SSO_APPROVAL", "INVOICE_OVERDUE"],
      pendingSso: [
        {
          providerId: "oidc-acme",
          issuer: "https://idp.acme.test",
          domains: ["acme.test", "acme.example"],
        },
      ],
      overdueInvoices: 2,
    });
  });

  it("a wallet frozen on another account is not this row's reason", () => {
    expect(
      orgNeedsActionReasons(
        {
          ssoProviders: [],
          billingAccount: {
            id: "ba-1",
            fundingSource: "WALLET",
            walletBalancePaise: null,
          },
          _count: { orgMemberships: 1, invoices: 0 },
        },
        new Set(["ba-other"]),
      ),
    ).toEqual([]);
  });

  it("has words for every reason", () => {
    for (const reason of ORG_NEEDS_ACTION_REASONS) {
      expect(ORG_NEEDS_ACTION_REASON[reason].label).toMatch(/^[A-Z]/);
    }
    expect(ORG_NEEDS_ACTION_REASON).toMatchObject({
      SSO_APPROVAL: { label: "SSO approval pending" },
      WALLET_FROZEN: { label: "Wallet frozen" },
      INVOICE_OVERDUE: { label: "Invoice overdue" },
    });
  });
});

it("refuses an unknown status with 400 before reading", async () => {
  const res = await call("?status=LOST");
  expect(res.status).toBe(400);
  await expect(res.json()).resolves.toMatchObject({ code: "INVALID_STATUS" });
  expect(mockOrg.findMany).not.toHaveBeenCalled();
});
