/**
 * @jest-environment node
 */

/**
 * A Home link opens its list on the set its figure counted: each queue tile's
 * path, read the way the list reads its URL, yields the predicate the count used.
 */

import { NextRequest } from "next/server";

import { GET as getDisputes } from "../../app/api/admin/disputes/route";
import { GET as getProposals } from "../../app/api/admin/ops-proposals/route";
import { GET as getHeldReferrals } from "../../app/api/admin/referrals/held/route";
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
  dispute: { findMany: jest.fn(), count: jest.fn() },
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

/** A tile's link, split the way the browser would: the page and its query. */
function tileLink(key: QueueKey) {
  const url = new URL(QUEUES[key].path, "http://localhost/dashboard/admin/");
  return { page: url.pathname, query: url.searchParams };
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const model of Object.values(mockPrisma)) {
    model.findMany.mockResolvedValue([]);
    model.count.mockResolvedValue(0);
  }
});

describe("queue tiles", () => {
  it("Open disputes opens the list on the open set the tile counts", async () => {
    const { page, query } = tileLink("disputes");
    expect(page).toBe("/dashboard/admin/money/disputes");
    // No query: the list's default view, which it requests as `state=open`.
    expect([...query.keys()]).toEqual([]);
    const res = await getDisputes(
      new NextRequest(
        "http://localhost/api/admin/disputes?state=open&page=1&limit=20",
      ),
    );
    expect(res.status).toBe(200);
    // The list total uses the same predicate as the tile's count.
    expect(mockPrisma.dispute.count).toHaveBeenNthCalledWith(1, {
      where: OPEN_DISPUTE_WHERE,
    });
    // The waiting-first page split keeps the open set instead of overwriting it.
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
    // Approvals is a tab of Payouts; the tab reads its list with no other filter.
    expect(page).toBe("/dashboard/admin/money/payouts");
    expect(Object.fromEntries(query)).toEqual({ tab: "approvals" });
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
