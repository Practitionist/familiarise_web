/**
 * @vitest-environment node
 */

/**
 * The buyer's review doors and the seller's reply and report doors, through the
 * real routes, `requireApiAuth`, `requireProductManager` and `requireOrgAccess`:
 * who is refused (nothing written), what each outcome answers, and that every
 * write purges the product's surfaces only after it committed. The insert's own
 * proof of an opened purchase is pinned on the database tier.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
type Actor = { id: string; role: "USER"; expertProfileId: string | null };
const ACTORS: Record<string, Actor> = vi.hoisted(() => ({
  buyer: { id: "u_buyer", role: "USER", expertProfileId: null },
  owner: { id: "u_owner", role: "USER", expertProfileId: "cp_owner" },
  otherOwner: { id: "u_other", role: "USER", expertProfileId: "cp_other" },
  manager: { id: "u_mgr", role: "USER", expertProfileId: null },
  member: { id: "u_member", role: "USER", expertProfileId: null },
}));
let mockActor: Actor | null = vi.hoisted(() => ACTORS.buyer);
const mockEvents: string[] = vi.hoisted(() => []);

vi.mock("../../lib/auth-session-lookup", () => ({
  __esModule: true,
  lookupSession: async () =>
    mockActor
      ? {
          kind: "found",
          session: { user: { ...mockActor, twoFactorEnabled: true } },
        }
      : { kind: "none" },
}));
vi.mock("next/cache", () => ({
  revalidatePath: (path: string) => mockEvents.push(`purge ${path}`),
  revalidateTag: vi.fn(),
}));
vi.mock("../../lib/digital-products/review-notices", () => ({
  stageProductReviewReceivedBell: async (_tx: unknown, reviewId: string) => {
    mockEvents.push(`stage received ${reviewId}`);
    return { id: `bell_received_${reviewId}` };
  },
  stageProductReviewRepliedBell: async (_tx: unknown, reviewId: string) => {
    mockEvents.push(`stage replied ${reviewId}`);
    return { id: `bell_replied_${reviewId}` };
  },
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: async (bundle: { bells: { id: string }[] }) => {
    mockEvents.push(`flush ${bundle.bells.map((b) => b.id).join(",")}`);
  },
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  reviewWriteLimiter: {},
  spamLimiter: {},
}));

const orgs: Record<string, { status: string; canHost: boolean }> = vi.hoisted(
  () => ({
    org_a: { status: "ACTIVE", canHost: true },
  }),
);
const memberships: Record<string, { status: string; role: string }> =
  vi.hoisted(() => ({
    "u_mgr|org_a": { status: "ACTIVE", role: "MANAGER" },
    "u_member|org_a": { status: "ACTIVE", role: "LEARNER" },
  }));
const PRODUCTS: Record<string, Record<string, unknown>> = vi.hoisted(() => ({
  dp_cp: {
    id: "dp_cp",
    expertProfileId: "cp_owner",
    organizationId: null,
    organization: null,
    slug: "cp-guide",
    status: "PUBLISHED",
    category: "DOCUMENT",
    takenDownAt: null,
  },
  dp_org: {
    id: "dp_org",
    expertProfileId: null,
    organizationId: "org_a",
    organization: { slug: "org-a" },
    slug: "org-guide",
    status: "PUBLISHED",
    category: "DOCUMENT",
    takenDownAt: null,
  },
}));

type Review = {
  id: string;
  productId: string;
  buyerId: string;
  rating: number;
  body: string | null;
  revisionNo: number;
  removedAt: Date | null;
  replyBody: string | null;
  replyRemovedAt: Date | null;
  reportedAt: Date | null;
};
const mockState = vi.hoisted(() => ({
  eligible: true,
  review: null as Review | null,
  failProductLookup: false,
}));

function matchesProduct(
  row: Record<string, unknown>,
  where: Record<string, unknown>,
) {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === "object" && "not" in cond) {
      return row[key] !== (cond as { not: unknown }).not;
    }
    return row[key] === cond;
  });
}

function matchesReview(where: Record<string, unknown>): boolean {
  const row = mockState.review as Record<string, unknown> | null;
  if (!row) return false;
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === "object" && "not" in cond) {
      return row[key] !== (cond as { not: unknown }).not;
    }
    return row[key] === cond;
  });
}

vi.mock("../../lib/prisma", () => {
  const review = {
    updateMany: async ({
      where,
      data,
    }: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      mockEvents.push("write");
      if (!matchesReview(where)) return { count: 0 };
      const next = { ...data };
      if (typeof next.revisionNo === "object") {
        next.revisionNo = (mockState.review?.revisionNo ?? 0) + 1;
      }
      mockState.review = {
        ...(mockState.review as Review),
        ...(next as Partial<Review>),
      };
      return { count: 1 };
    },
    deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
      mockEvents.push("write");
      if (!matchesReview(where)) return { count: 0 };
      mockState.review = null;
      return { count: 1 };
    },
    count: async ({ where }: { where: Record<string, unknown> }) =>
      matchesReview(where) ? 1 : 0,
    findUnique: async () =>
      mockState.review
        ? {
            rating: mockState.review.rating,
            body: mockState.review.body,
            removedAt: mockState.review.removedAt,
          }
        : null,
  };
  const db = {
    digitalProduct: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        Object.values(PRODUCTS).find((p) => matchesProduct(p, where)) ?? null,
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (mockState.failProductLookup) throw new Error("connection reset");
        return PRODUCTS[where.id] ?? null;
      },
    },
    digitalProductReview: review,
    digitalProductReviewRevision: {
      create: async () => {
        mockEvents.push("revision");
        return {};
      },
    },
    digitalProductPurchase: { count: async () => (mockState.eligible ? 1 : 0) },
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        orgs[where.id]
          ? {
              id: where.id,
              canSponsor: false,
              billingAccount: null,
              ...orgs[where.id],
            }
          : null,
    },
    orgMembership: {
      findUnique: async ({
        where,
      }: {
        where: {
          userId_organizationId: { userId: string; organizationId: string };
        };
      }) => {
        const { userId, organizationId } = where.userId_organizationId;
        const m = memberships[`${userId}|${organizationId}`];
        return m ? { id: `m_${userId}`, userId, organizationId, ...m } : null;
      },
    },
  };
  const tx = {
    ...db,
    // The lock read answers the caller's review; the insert answers a row only for an eligible buyer.
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes("INSERT INTO")) {
        mockEvents.push("write");
        if (!mockState.eligible || mockState.review) return [];
        mockState.review = {
          id: "rv_new",
          productId: "dp_cp",
          buyerId: "u_buyer",
          rating: 4,
          body: null,
          revisionNo: 1,
          removedAt: null,
          replyBody: null,
          replyRemovedAt: null,
          reportedAt: null,
        };
        return [{ id: "rv_new" }];
      }
      return mockState.review ? [{ ...mockState.review }] : [];
    },
  };
  return {
    __esModule: true,
    default: {
      ...db,
      $transaction: async (cb: (t: typeof tx) => unknown) => {
        const result = await cb(tx);
        mockEvents.push("commit");
        return result;
      },
    },
  };
});

import {
  GET,
  PUT,
  DELETE,
} from "../../app/api/digital-products/[productId]/review/route";
import {
  PUT as reply,
  DELETE as clearReply,
} from "../../app/api/digital-products/[productId]/reviews/[reviewId]/reply/route";
import { POST as report } from "../../app/api/digital-products/[productId]/reviews/[reviewId]/report/route";

const json = (body: unknown, method = "PUT") =>
  new Request("http://x", {
    method,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const productParams = (productId = "dp_cp") => ({
  params: Promise.resolve({ productId }),
});
const reviewParams = (productId = "dp_cp") => ({
  params: Promise.resolve({ productId, reviewId: "rv_1" }),
});

function existingReview(over: Partial<Review> = {}): Review {
  return {
    id: "rv_1",
    productId: "dp_cp",
    buyerId: "u_buyer",
    rating: 4,
    body: "Good",
    revisionNo: 1,
    removedAt: null,
    replyBody: null,
    replyRemovedAt: null,
    reportedAt: null,
    ...over,
  };
}

beforeEach(() => {
  process.env.ENABLE_HOST_ORGS = "true";
  mockActor = ACTORS.buyer;
  mockEvents.length = 0;
  mockState.eligible = true;
  mockState.review = null;
  mockState.failProductLookup = false;
  orgs.org_a = { status: "ACTIVE", canHost: true };
});

describe("the buyer's own review", () => {
  it("asks a signed-out caller to sign in and writes nothing", async () => {
    mockActor = null;
    expect((await PUT(json({ rating: 5 }), productParams())).status).toBe(401);
    expect(
      (await DELETE(new Request("http://x"), productParams())).status,
    ).toBe(401);
    expect((await GET(new Request("http://x"), productParams())).status).toBe(
      401,
    );
    expect(mockEvents).toEqual([]);
  });

  it("refuses a buyer without an opened purchase with the one 403", async () => {
    mockState.eligible = false;
    const res = await PUT(json({ rating: 5 }), productParams());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      code: "REVIEW_NOT_ALLOWED",
      error:
        "Only buyers who have played or downloaded this product can review it.",
    });
    expect(mockEvents).not.toContain("purge /explore/products/cp-guide");
  });

  it("creates the review, then purges the product's surfaces after the commit", async () => {
    const res = await PUT(json({ rating: 4, body: "  " }), productParams());
    expect(res.status).toBe(201);
    expect((await res.json()).data).toEqual({
      id: "rv_new",
      outcome: "created",
    });
    expect(mockEvents.indexOf("commit")).toBeGreaterThan(-1);
    expect(mockEvents.indexOf("commit")).toBeLessThan(
      mockEvents.indexOf("purge /explore/products/cp-guide"),
    );
  });

  it("stages the seller's bell inside the create and attempts it after the commit", async () => {
    await PUT(json({ rating: 4 }), productParams());
    expect(mockEvents.slice(0, 4)).toEqual([
      "write",
      "stage received rv_new",
      "commit",
      "flush bell_received_rv_new",
    ]);
    expect(mockEvents.slice(4)).toContain("purge /explore/products/cp-guide");
  });

  it("stages no bell for an edit", async () => {
    mockState.review = existingReview();
    await PUT(json({ rating: 1 }), productParams());
    expect(mockEvents.some((e) => /^(stage|flush)/.test(e))).toBe(false);
  });

  it("edits the review it has: one revision, the next number, no second row", async () => {
    mockState.review = existingReview();
    const res = await PUT(
      json({ rating: 2, body: "Changed my mind" }),
      productParams(),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).data.outcome).toBe("edited");
    expect(mockEvents.filter((e) => e === "revision")).toHaveLength(1);
    // The update, and no insert.
    expect(mockEvents.filter((e) => e === "write")).toHaveLength(1);
    expect(mockState.review).toMatchObject({ rating: 2, revisionNo: 2 });
  });

  it("writes nothing on an unchanged save but purges, so a retry repairs a purge that failed after the commit", async () => {
    mockState.review = existingReview();
    mockState.failProductLookup = true;
    await expect(
      PUT(json({ rating: 2, body: "Changed" }), productParams()),
    ).rejects.toThrow("connection reset");
    expect(mockState.review).toMatchObject({ rating: 2, revisionNo: 2 });

    mockState.failProductLookup = false;
    mockEvents.length = 0;
    const res = await PUT(
      json({ rating: 2, body: "Changed" }),
      productParams(),
    );
    expect((await res.json()).data.outcome).toBe("unchanged");
    expect(mockEvents[0]).toBe("commit");
    expect(mockEvents).toContain("purge /explore/products/cp-guide");
    expect(mockEvents).not.toContain("write");
  });

  it("refuses an edit and a delete of a staff-removed review with 409", async () => {
    mockState.review = existingReview({ removedAt: new Date() });
    const edit = await PUT(json({ rating: 5 }), productParams());
    expect(edit.status).toBe(409);
    expect((await edit.json()).code).toBe("REVIEW_REMOVED");
    const del = await DELETE(new Request("http://x"), productParams());
    expect(del.status).toBe(409);
    expect(mockState.review).not.toBeNull();
    expect(mockEvents.some((e) => e.startsWith("purge"))).toBe(false);
  });

  it("deletes the caller's own review and purges after", async () => {
    mockState.review = existingReview();
    const res = await DELETE(new Request("http://x"), productParams());
    expect(res.status).toBe(200);
    expect(mockState.review).toBeNull();
    expect(mockEvents.indexOf("write")).toBeLessThan(
      mockEvents.indexOf("purge /explore/products/cp-guide"),
    );
  });

  it("answers the caller's review and whether they may write", async () => {
    mockState.review = existingReview();
    const res = await GET(new Request("http://x"), productParams());
    expect((await res.json()).data).toEqual({
      review: { rating: 4, body: "Good", removed: false },
      canReview: true,
    });
  });
});

const SELLER_DOORS: Array<[string, (productId?: string) => Promise<Response>]> =
  [
    [
      "reply",
      (p) => reply(json({ body: "Thanks for buying" }), reviewParams(p)),
    ],
    [
      "clear reply",
      (p) =>
        clearReply(
          new Request("http://x", { method: "DELETE" }),
          reviewParams(p),
        ),
    ],
    [
      "report",
      (p) =>
        report(
          json({ reason: "Not about this product" }, "POST"),
          reviewParams(p),
        ),
    ],
  ];

describe("the seller's reply and report", () => {
  it.each(
    [
      [null, "dp_cp", 401],
      ["buyer", "dp_cp", 404],
      ["otherOwner", "dp_cp", 404],
      ["member", "dp_org", 404],
    ].flatMap(([who, productId, status]) =>
      SELLER_DOORS.map(
        ([name, call]) => [who, name, productId, status, call] as const,
      ),
    ),
  )(
    "refuses %s at %s on %s with %i and writes nothing",
    async (who, _n, productId, status, call) => {
      mockActor = who ? ACTORS[who as string] : null;
      mockState.review = existingReview({
        productId: productId as string,
        replyBody: "x",
      });
      expect((await call(productId as string)).status).toBe(status);
      expect(mockEvents).toEqual([]);
    },
  );

  it.each(SELLER_DOORS)(
    "refuses a catalog manager of a suspended organisation at %s with the existing 409",
    async (_n, call) => {
      mockActor = ACTORS.manager;
      orgs.org_a = { status: "SUSPENDED", canHost: true };
      mockState.review = existingReview({
        productId: "dp_org",
        replyBody: "x",
      });
      const res = await call("dp_org");
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("ORG_NOT_ACTIVE");
      expect(mockEvents).toEqual([]);
    },
  );

  it.each(SELLER_DOORS)(
    "answers 404 for a review of another product at %s",
    async (_n, call) => {
      mockActor = ACTORS.owner;
      mockState.review = existingReview({
        productId: "dp_org",
        replyBody: "x",
      });
      expect((await call("dp_cp")).status).toBe(404);
      expect(mockState.review).toMatchObject({
        reportedAt: null,
        replyBody: "x",
      });
    },
  );

  it("lets a catalog manager reply, then purges the organisation's surfaces after the write", async () => {
    mockActor = ACTORS.manager;
    mockState.review = existingReview({ productId: "dp_org" });
    const res = await reply(json({ body: "Thanks" }), reviewParams("dp_org"));
    expect(res.status).toBe(200);
    expect(mockState.review).toMatchObject({ replyBody: "Thanks" });
    expect(mockEvents.indexOf("write")).toBeLessThan(
      mockEvents.indexOf("purge /explore/products/org-guide"),
    );
    expect(mockEvents).toContain(
      "purge /explore/enterprise/organisations/org-a",
    );
  });

  it("stages the author's bell with the first reply only, attempted after the commit", async () => {
    mockActor = ACTORS.owner;
    mockState.review = existingReview();
    await reply(json({ body: "Thanks" }), reviewParams());
    expect(mockEvents.slice(0, 4)).toEqual([
      "write",
      "stage replied rv_1",
      "commit",
      "flush bell_replied_rv_1",
    ]);
    expect(mockEvents.slice(4)).toContain("purge /explore/products/cp-guide");
    mockEvents.length = 0;
    await reply(json({ body: "Thanks again" }), reviewParams());
    expect(mockState.review).toMatchObject({ replyBody: "Thanks again" });
    expect(mockEvents.some((e) => /^(stage|flush)/.test(e))).toBe(false);
  });

  it("refuses a reply after staff removed the earlier one with 409", async () => {
    mockActor = ACTORS.owner;
    mockState.review = existingReview({
      replyBody: "Rude",
      replyRemovedAt: new Date(),
    });
    const res = await reply(json({ body: "Again" }), reviewParams());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("REPLY_REMOVED");
    expect(mockState.review).toMatchObject({ replyBody: "Rude" });
  });

  it("reports a review once; a second report is 409", async () => {
    mockActor = ACTORS.owner;
    mockState.review = existingReview();
    const first = await report(
      json({ reason: "Not a real buyer" }, "POST"),
      reviewParams(),
    );
    expect(first.status).toBe(200);
    const second = await report(
      json({ reason: "Still not a real buyer" }, "POST"),
      reviewParams(),
    );
    expect(second.status).toBe(409);
    expect((await second.json()).code).toBe("ALREADY_REPORTED");
  });
});
