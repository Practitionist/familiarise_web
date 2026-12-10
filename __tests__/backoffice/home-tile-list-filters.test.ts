/**
 * @jest-environment node
 */

/**
 * A Home link opens its list on the set its figure counted: each queue tile's
 * path, read the way the list reads its URL, yields the predicate the count used.
 */

import { NextRequest } from "next/server";
import type { ReactElement } from "react";

import { GET as getDisputes } from "../../app/api/admin/disputes/route";
import { GET as getProposals } from "../../app/api/admin/ops-proposals/route";
import { GET as getPayments } from "../../app/api/admin/payments/route";
import { GET as getHeldReferrals } from "../../app/api/admin/referrals/held/route";
import { GET as getRefunds } from "../../app/api/admin/refunds/route";
import { MoneyTabBody } from "../../components/dashboard/backoffice/money/MoneyTabBody";
import type { BackofficeCapability } from "../../lib/backoffice/capability";
import { HOME_TILE_LIST_QUERY } from "../../lib/backoffice/money-list-schemas";
import { proposalStatusWhere } from "../../lib/backoffice/ops-proposals";
import {
  productFiltersSchema,
  productsWhere,
} from "../../lib/backoffice/products-read";
import {
  HELD_REFERRAL_WHERE,
  OPEN_DISPUTE_WHERE,
  OPEN_PRODUCT_REPORT_WHERE,
} from "../../lib/backoffice/queue-predicates";
import { QUEUES, type QueueKey } from "../../lib/backoffice/queues";
import {
  inboxBadgeFilters,
  inboxViewFilters,
  parseInboxFilters,
} from "../../lib/support/inbox-query";

const mockPrisma = {
  payment: { findMany: jest.fn(), count: jest.fn() },
  refund: { findMany: jest.fn(), count: jest.fn() },
  dispute: { findMany: jest.fn(), count: jest.fn(), groupBy: jest.fn() },
  referral: { findMany: jest.fn(), count: jest.fn() },
  opsActionProposal: { findMany: jest.fn(), count: jest.fn() },
};

jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "ADMIN" } },
  }),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));

const CAP = {
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  audience: "ADMIN",
} as unknown as BackofficeCapability;

/** A tile's link, split the way the browser would: the page and its query. */
function tileLink(key: QueueKey) {
  const url = new URL(QUEUES[key].path, "http://localhost/dashboard/admin/");
  return { page: url.pathname, query: url.searchParams };
}

/** The `initialStatus` MoneyTabBody hands the list for a link's query string. */
async function initialStatusFor(
  tab: "payments" | "refunds" | "disputes",
  query: URLSearchParams,
) {
  const el = (await MoneyTabBody({
    tabKey: tab,
    cap: CAP,
    viewer: { userId: "op-1", role: "ADMIN" },
    searchParams: Object.fromEntries(query),
  })) as ReactElement<{ initialStatus?: string }>;
  return el.props.initialStatus;
}

const listUrl = (path: string, status: string | undefined) =>
  new NextRequest(`http://localhost${path}?status=${status}&page=1&limit=20`);

beforeEach(() => {
  jest.clearAllMocks();
  for (const model of Object.values(mockPrisma)) {
    model.findMany.mockResolvedValue([]);
    model.count.mockResolvedValue(0);
  }
  mockPrisma.dispute.groupBy.mockResolvedValue([]);
});

describe("queue tiles", () => {
  it("Open disputes opens the list on the open set the tile counts", async () => {
    const { page, query } = tileLink("disputes");
    expect(page).toBe("/dashboard/admin/money/disputes");
    const status = await initialStatusFor("disputes", query);
    expect(status).toBe("OPEN");
    const res = await getDisputes(listUrl("/api/admin/disputes", status));
    expect(res.status).toBe(200);
    // The list total uses the same predicate as the tile's count.
    expect(mockPrisma.dispute.count).toHaveBeenNthCalledWith(1, {
      where: OPEN_DISPUTE_WHERE,
    });
    // The open/closed page split keeps the open set instead of overwriting it.
    const splits = mockPrisma.dispute.count.mock.calls
      .map(([args]) => args.where)
      .filter((where) => Array.isArray(where?.AND));
    expect(splits.length).toBeGreaterThan(0);
    for (const where of splits)
      expect(where.AND[0]).toEqual(OPEN_DISPUTE_WHERE);
  });

  it("Support opens the inbox on its default view, the one the tile and the badge count", () => {
    const { page, query } = tileLink("support");
    expect(page).toBe("/dashboard/admin/support");
    const opened = parseInboxFilters((key) => query.get(key), "op-1");
    expect(opened).toEqual(inboxViewFilters("op-1", "needs-reply"));
    expect(opened).toEqual(inboxBadgeFilters("op-1"));
  });

  it("Support deadlines opens the inbox on the view the tile counts", () => {
    const { page, query } = tileLink("supportAtRisk");
    expect(page).toBe("/dashboard/admin/support");
    const opened = parseInboxFilters((key) => query.get(key), "op-1");
    expect(opened.view).toBe("sla-at-risk");
    expect(opened).toEqual(inboxViewFilters("op-1", "sla-at-risk"));
  });

  it("Product reports opens Moderation's Products tab on the products that carry an open report", () => {
    const { page, query } = tileLink("productReports");
    expect(page).toBe("/dashboard/admin/moderation");
    expect(query.get("tab")).toBe("products");
    // The tab reads its list with the URL's own filters: none, so the default view.
    const filters = productFiltersSchema.parse(Object.fromEntries(query));
    expect(productsWhere(filters)).toEqual({
      AND: [{ reports: { some: OPEN_PRODUCT_REPORT_WHERE } }],
    });
  });

  it("Held referrals opens the tab whose list reads the held set", async () => {
    const { page, query } = tileLink("heldReferrals");
    expect(page).toBe("/dashboard/admin/referral-credits");
    expect(query.get("tab")).toBe("held");
    const res = await getHeldReferrals(
      new NextRequest("http://localhost/api/admin/referrals/held"),
    );
    expect(res.status).toBe(200);
    expect(mockPrisma.referral.count).toHaveBeenCalledWith({
      where: HELD_REFERRAL_WHERE,
    });
    expect(HELD_REFERRAL_WHERE).toEqual({ status: "HELD" });
  });

  it("Approvals opens the list on proposals still open, as the tile counts them", async () => {
    const { page, query } = tileLink("approvals");
    expect(page).toBe("/dashboard/admin/money/approvals");
    expect([...query.keys()]).toEqual([]);
    const before = new Date();
    const res = await getProposals(
      new NextRequest("http://localhost/api/admin/ops-proposals"),
    );
    expect(res.status).toBe(200);
    const [{ where }] = mockPrisma.opsActionProposal.count.mock.calls[0];
    expect(where.status).toBe("PROPOSED");
    expect(Object.keys(where)).toEqual(
      Object.keys(proposalStatusWhere("PROPOSED", before)),
    );
    expect(where.expiresAt.gt.getTime()).toBeGreaterThanOrEqual(
      before.getTime(),
    );
  });

  it("the queue tiles with a tab open a tab their page defines", () => {
    expect(QUEUES.orgVerification.path).toBe("verification?tab=organizations");
    expect(QUEUES.breaches.path).toBe("compliance?tab=breaches");
    expect(QUEUES.erasures.path).toBe("compliance");
    expect(QUEUES.expertVerification.path).toBe("verification");
  });
});

describe("Today links", () => {
  it("Captured opens Payments on SUCCEEDED", async () => {
    const status = await initialStatusFor(
      "payments",
      new URLSearchParams(HOME_TILE_LIST_QUERY.payments),
    );
    expect(status).toBe("SUCCEEDED");
    const res = await getPayments(listUrl("/api/admin/payments", status));
    expect(res.status).toBe(200);
    expect(mockPrisma.payment.count).toHaveBeenCalledWith({
      where: { paymentStatus: "SUCCEEDED" },
    });
  });

  it("Refunded opens Refunds on SUCCEEDED", async () => {
    const status = await initialStatusFor(
      "refunds",
      new URLSearchParams(HOME_TILE_LIST_QUERY.refunds),
    );
    expect(status).toBe("SUCCEEDED");
    const res = await getRefunds(listUrl("/api/admin/refunds", status));
    expect(res.status).toBe(200);
    expect(mockPrisma.refund.count).toHaveBeenNthCalledWith(1, {
      where: { status: "SUCCEEDED" },
    });
  });
});

it("ignores a status the list does not know", async () => {
  const el = (await MoneyTabBody({
    tabKey: "disputes",
    cap: CAP,
    viewer: { userId: "op-1", role: "ADMIN" },
    searchParams: { status: "NOT_A_STATUS" },
  })) as ReactElement<{ initialStatus?: string }>;
  expect(el.props.initialStatus).toBeUndefined();
});
