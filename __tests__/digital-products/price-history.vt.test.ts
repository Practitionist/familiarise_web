/**
 * @vitest-environment node
 */

/**
 * A published product's price history: publishing records the price at the
 * instant it writes as `publishedAt`, and a price edit of a PUBLISHED product
 * records the new price in its own transaction (with a baseline first when the
 * publication has no row). The edit is conditional on the price it read, so two
 * concurrent edits cannot both record against one earlier price.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u_owner", expertProfileId: "cp_owner" } },
  }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

interface PriceRow {
  productId: string;
  pricePaise: number;
  effectiveFrom: Date;
}
type Where = Record<string, unknown>;
const state = vi.hoisted(() => ({
  status: "PUBLISHED",
  pricePaise: 550_000,
  publishedAt: new Date("2026-10-01T00:00:00Z") as Date | null,
  title: "Guide",
}));
const rows: PriceRow[] = vi.hoisted(() => []);
const publishWrites: { data: { publishedAt: Date } }[] = vi.hoisted(() => []);
let readBarrier: { waiting: number; release: () => void } | null = vi.hoisted(
  () => null,
);

/** Whether the product matches a `where` the routes write with. */
function matches(where: Where): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === "id" || key === "assets" || key === "takenDownAt") return true;
    const have = state[key as keyof typeof state];
    if (want && typeof want === "object" && "in" in want) {
      return (want.in as unknown[]).includes(have);
    }
    if (want instanceof Date) {
      return have instanceof Date && have.getTime() === want.getTime();
    }
    return have === want;
  });
}

const tx = await vi.hoisted(async () => ({
  $executeRaw: async () => 1,
  digitalProduct: {
    findUniqueOrThrow: async ({ select }: { select: Where }) => {
      const row: Where = { id: "dp_1", ...state, updatedAt: new Date() };
      const read = Object.fromEntries(
        Object.keys(select).map((key) => [key, row[key]]),
      );
      const barrier = readBarrier;
      if (barrier && barrier.waiting < 2) {
        // Both edits read before either writes.
        barrier.waiting += 1;
        if (barrier.waiting === 2) barrier.release();
        else await new Promise<void>((r) => (barrier.release = r));
      }
      return read;
    },
    updateMany: async ({ where, data }: { where: Where; data: Where }) => {
      if (!matches(where)) return { count: 0 };
      if (data.status === "PUBLISHED") {
        publishWrites.push({ data: data as { publishedAt: Date } });
      }
      Object.assign(state, data);
      return { count: 1 };
    },
  },
  digitalProductPriceChange: {
    findFirst: async ({
      where,
    }: {
      where: { productId: string; effectiveFrom: { gte: Date } };
    }) =>
      rows.find(
        (r) =>
          r.productId === where.productId &&
          r.effectiveFrom >= where.effectiveFrom.gte,
      ) ?? null,
    createMany: async ({ data }: { data: PriceRow[] }) => {
      rows.push(...data);
      return { count: data.length };
    },
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (cb: (t: typeof tx) => Promise<unknown>) => cb(tx),
    digitalProduct: {
      findFirst: async () => ({
        id: "dp_1",
        expertProfileId: "cp_owner",
        organizationId: null,
        organization: null,
        slug: "guide-1",
        status: state.status,
        category: "DOCUMENT",
        takenDownAt: null,
      }),
    },
  },
}));

import { POST as publishRoute } from "../../app/api/digital-products/[productId]/publish/route";
import { PATCH } from "../../app/api/digital-products/[productId]/route";

const params = { params: Promise.resolve({ productId: "dp_1" }) };
const req = (body?: unknown) =>
  new Request("http://localhost/x", {
    method: "POST",
    body: body === undefined ? null : JSON.stringify(body),
  });
const published = new Date("2026-10-01T00:00:00Z");

beforeEach(() => {
  Object.assign(state, {
    status: "PUBLISHED",
    pricePaise: 550_000,
    publishedAt: published,
    title: "Guide",
  });
  rows.length = 0;
  publishWrites.length = 0;
  readBarrier = null;
});

it("records the price at the instant publishing writes, and nothing when the publish loses its CAS", async () => {
  state.status = "DRAFT";
  state.publishedAt = null;
  expect((await publishRoute(req(), params)).status).toBe(200);
  expect(publishWrites).toHaveLength(1);
  expect(rows).toEqual([
    {
      productId: "dp_1",
      pricePaise: 550_000,
      effectiveFrom: publishWrites[0].data.publishedAt,
    },
  ]);

  // Already published: the status CAS matches nothing and nothing is recorded.
  expect((await publishRoute(req(), params)).status).toBe(409);
  expect(rows).toHaveLength(1);
});

it("records a published product's new price, after a baseline first observed at the edit when its publication has none", async () => {
  // Published before price history existed: the price before this edit is first seen now, not at publishedAt.
  rows.push({
    productId: "dp_1",
    pricePaise: 900_000,
    effectiveFrom: new Date("2026-09-01T00:00:00Z"),
  });
  const before = Date.now();
  expect((await PATCH(req({ pricePaise: 200_000 }), params)).status).toBe(200);
  expect(rows.slice(1).map((r) => r.pricePaise)).toEqual([550_000, 200_000]);
  const [baseline, change] = rows.slice(1);
  expect(change.effectiveFrom.getTime()).toBeGreaterThanOrEqual(before);
  expect(baseline.effectiveFrom.getTime()).toBe(
    change.effectiveFrom.getTime() - 1,
  );

  // The publication now has rows, so the next change records only itself.
  expect((await PATCH(req({ pricePaise: 150_000 }), params)).status).toBe(200);
  expect(rows.slice(3).map((r) => r.pricePaise)).toEqual([150_000]);
});

it("records nothing for an unchanged price, another field, a draft or an archived product", async () => {
  expect((await PATCH(req({ pricePaise: 550_000 }), params)).status).toBe(200);
  expect((await PATCH(req({ title: "Better guide" }), params)).status).toBe(
    200,
  );
  state.status = "DRAFT";
  expect((await PATCH(req({ pricePaise: 200_000 }), params)).status).toBe(200);
  state.status = "ARCHIVED";
  expect((await PATCH(req({ pricePaise: 300_000 }), params)).status).toBe(200);
  expect(state.pricePaise).toBe(300_000);
  expect(rows).toHaveLength(0);
});

it("lets only one of two concurrent price edits succeed against the same earlier price", async () => {
  rows.push({
    productId: "dp_1",
    pricePaise: 550_000,
    effectiveFrom: published,
  });
  readBarrier = { waiting: 0, release: () => {} };
  const [a, b] = await Promise.all([
    PATCH(req({ pricePaise: 200_000 }), params),
    PATCH(req({ pricePaise: 300_000 }), params),
  ]);
  expect([a.status, b.status].sort()).toEqual([200, 409]);
  const refused = a.status === 409 ? a : b;
  expect((await refused.json()).code).toBe("PRODUCT_CHANGED");
  expect(rows).toHaveLength(2);
  expect(rows[1].pricePaise).toBe(state.pricePaise);
});
