/**
 * @vitest-environment node
 */

/**
 * The section doors of a product: only its manager reaches them (as the other
 * write routes), every write runs under the product row lock and proves the
 * caller's section and file ids belong to the product in the statement that
 * writes, and a published product's public pages are purged after the commit.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
type Actor = {
  id: string;
  role: "USER" | "ADMIN";
  expertProfileId: string | null;
};
const ACTORS: Record<string, Actor> = vi.hoisted(() => ({
  owner: { id: "u_owner", role: "USER", expertProfileId: "cp_owner" },
  otherExpert: { id: "u_x", role: "USER", expertProfileId: "cp_x" },
  manager: { id: "u_mgr", role: "USER", expertProfileId: null },
  member: { id: "u_member", role: "USER", expertProfileId: null },
}));
// null is a signed-out caller.
let mockActor: Actor | null = vi.hoisted(() => ACTORS.owner);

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
const mockRevalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({
  revalidatePath: (path: string) => mockRevalidatePath(path),
  revalidateTag: vi.fn(),
}));

type Product = {
  id: string;
  expertProfileId: string | null;
  organizationId: string | null;
  organization: { slug: string } | null;
  slug: string;
  status: string;
  category: string;
  takenDownAt: null;
};
type Section = { id: string; productId: string; title: string; order: number };
type Asset = {
  id: string;
  productId: string;
  lineageId: string;
  status: string;
  sectionId: string | null;
};
const mockDb: {
  products: Product[];
  orgs: Record<string, { status: string; canHost: boolean }>;
  sections: Section[];
  assets: Asset[];
  /** The lock and every write, in order. */
  calls: string[];
} = vi.hoisted(() => ({
  products: [],
  orgs: {},
  sections: [],
  assets: [],
  calls: [],
}));
const memberships: Record<string, { status: string; role: string }> =
  vi.hoisted(() => ({
    "u_mgr|org_a": { status: "ACTIVE", role: "MANAGER" },
    "u_member|org_a": { status: "ACTIVE", role: "LEARNER" },
  }));

const WRITES = ["create", "updateMany", "deleteMany"];

vi.mock("../../lib/prisma", () => {
  const productOf = (id: string) => mockDb.products.find((p) => p.id === id);
  const sectionWhere = (s: Section, where: Record<string, unknown>) =>
    (where.id === undefined || s.id === where.id) &&
    s.productId === where.productId;
  const assetWhere = (a: Asset, where: Record<string, unknown>) => {
    if (where.id !== undefined && a.id !== where.id) return false;
    if (a.productId !== where.productId) return false;
    if (where.lineageId !== undefined && a.lineageId !== where.lineageId) {
      return false;
    }
    const status = where.status as { in: string[] } | undefined;
    if (status && !status.in.includes(a.status)) return false;
    const product = where.product as
      { sections: { some: { id: string } } } | undefined;
    if (product) {
      const wanted = product.sections.some.id;
      return mockDb.sections.some(
        (s) => s.id === wanted && s.productId === a.productId,
      );
    }
    return true;
  };
  const log =
    <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
    (...a: A) => {
      mockDb.calls.push(name);
      return fn(...a);
    };
  const db = {
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        mockDb.orgs[where.id]
          ? {
              id: where.id,
              canSponsor: false,
              billingAccount: null,
              ...mockDb.orgs[where.id],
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
    digitalProduct: {
      findFirst: async ({
        where,
      }: {
        where: {
          id: string;
          expertProfileId: string | null;
          organizationId?: { not: null };
        };
      }) => {
        const p = productOf(where.id);
        if (!p || p.expertProfileId !== where.expertProfileId) {
          return null;
        }
        if (where.organizationId && p.organizationId === null) return null;
        return { ...p };
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const p = productOf(where.id);
        return p ? { status: p.status } : null;
      },
    },
    digitalProductSection: {
      aggregate: async ({ where }: { where: { productId: string } }) => {
        const own = mockDb.sections.filter(
          (s) => s.productId === where.productId,
        );
        return {
          _count: { _all: own.length },
          _max: {
            order: own.length ? Math.max(...own.map((s) => s.order)) : null,
          },
        };
      },
      findMany: async ({ where }: { where: { productId: string } }) =>
        mockDb.sections
          .filter((s) => s.productId === where.productId)
          .map((s) => ({ id: s.id })),
      create: log(
        "section.create",
        async ({ data }: { data: Omit<Section, "id"> }) => {
          const row = { id: `sec_${mockDb.sections.length + 100}`, ...data };
          mockDb.sections.push(row);
          return { id: row.id, title: row.title, order: row.order };
        },
      ),
      updateMany: log(
        "section.updateMany",
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Partial<Section>;
        }) => {
          const hit = mockDb.sections.filter((s) => sectionWhere(s, where));
          for (const s of hit) Object.assign(s, data);
          return { count: hit.length };
        },
      ),
      deleteMany: log(
        "section.deleteMany",
        async ({ where }: { where: Record<string, unknown> }) => {
          const hit = mockDb.sections.filter((s) => sectionWhere(s, where));
          mockDb.sections = mockDb.sections.filter((s) => !hit.includes(s));
          // The foreign key sets the files' section to null.
          for (const a of mockDb.assets) {
            if (hit.some((s) => s.id === a.sectionId)) a.sectionId = null;
          }
          return { count: hit.length };
        },
      ),
    },
    digitalProductAsset: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const a = mockDb.assets.find((x) => assetWhere(x, where));
        return a ? { lineageId: a.lineageId } : null;
      },
      updateMany: log(
        "asset.updateMany",
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: { sectionId: string | null };
        }) => {
          const hit = mockDb.assets.filter((a) => assetWhere(a, where));
          for (const a of hit) a.sectionId = data.sectionId;
          return { count: hit.length };
        },
      ),
    },
  };
  const tx = {
    ...db,
    $executeRaw: async () => {
      mockDb.calls.push("lock");
      return 1;
    },
  };
  return {
    __esModule: true,
    default: { ...db, $transaction: (cb: (t: typeof tx) => unknown) => cb(tx) },
  };
});

import { POST as createSection } from "../../app/api/digital-products/[productId]/sections/route";
import {
  PATCH as renameSection,
  DELETE as deleteSection,
} from "../../app/api/digital-products/[productId]/sections/[sectionId]/route";
import { POST as reorderSections } from "../../app/api/digital-products/[productId]/sections/reorder/route";
import { PUT as moveFile } from "../../app/api/digital-products/[productId]/assets/[assetId]/section/route";
import { DIGITAL_PRODUCT_MAX_SECTIONS } from "../../lib/digital-products/constants";

const body = (method: string, payload: unknown) =>
  new Request("http://x", { method, body: JSON.stringify(payload) });
const product = vi.hoisted(() => (productId: string) => ({
  params: Promise.resolve({ productId }),
}));
const section = (productId: string, sectionId: string) => ({
  params: Promise.resolve({ productId, sectionId }),
});
const file = (productId: string, assetId: string) => ({
  params: Promise.resolve({ productId, assetId }),
});
const writes = () =>
  mockDb.calls.filter((c) => WRITES.some((w) => c.endsWith(`.${w}`)));

/** Every section door of `productId`, aimed at ids that exist on it. */
const doors = (productId: string, sectionId: string, assetId: string) =>
  [
    [
      "create",
      () => createSection(body("POST", { title: "Intro" }), product(productId)),
    ],
    [
      "rename",
      () =>
        renameSection(
          body("PATCH", { title: "Basics" }),
          section(productId, sectionId),
        ),
    ],
    [
      "reorder",
      () =>
        reorderSections(
          body("POST", {
            sectionIds: mockDb.sections
              .filter((s) => s.productId === productId)
              .map((s) => s.id)
              .reverse(),
          }),
          product(productId),
        ),
    ],
    [
      "move file",
      () => moveFile(body("PUT", { sectionId }), file(productId, assetId)),
    ],
    [
      "delete",
      () =>
        deleteSection(new Request("http://x"), section(productId, sectionId)),
    ],
  ] as const;
const CP_DOORS = doors("dp_cp", "sec_cp", "as_cp");
const ORG_DOORS = doors("dp_org", "sec_org", "as_org");

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ENABLE_HOST_ORGS = "true";
  mockActor = ACTORS.owner;
  mockDb.calls = [];
  mockDb.orgs = { org_a: { status: "ACTIVE", canHost: true } };
  mockDb.products = [
    {
      id: "dp_cp",
      expertProfileId: "cp_owner",
      organizationId: null,
      organization: null,
      slug: "guide-1",
      status: "DRAFT",
      category: "VIDEO",
      takenDownAt: null,
    },
    {
      id: "dp_org",
      expertProfileId: null,
      organizationId: "org_a",
      organization: { slug: "org-a" },
      slug: "org-guide",
      status: "DRAFT",
      category: "VIDEO",
      takenDownAt: null,
    },
  ];
  mockDb.sections = [
    { id: "sec_cp", productId: "dp_cp", title: "Week 1", order: 0 },
    { id: "sec_cp2", productId: "dp_cp", title: "Week 2", order: 3 },
    { id: "sec_org", productId: "dp_org", title: "Org", order: 0 },
  ];
  mockDb.assets = [
    // A current file, its replacement in flight and its retired first version.
    {
      id: "as_cp",
      productId: "dp_cp",
      lineageId: "lin_cp",
      status: "VERIFIED",
      sectionId: null,
    },
    {
      id: "as_cp_v3",
      productId: "dp_cp",
      lineageId: "lin_cp",
      status: "PENDING",
      sectionId: null,
    },
    {
      id: "as_cp_v1",
      productId: "dp_cp",
      lineageId: "lin_cp",
      status: "SUPERSEDED",
      sectionId: null,
    },
    {
      id: "as_other",
      productId: "dp_cp",
      lineageId: "lin_other",
      status: "VERIFIED",
      sectionId: null,
    },
    {
      id: "as_org",
      productId: "dp_org",
      lineageId: "lin_org",
      status: "VERIFIED",
      sectionId: null,
    },
  ];
});

describe("who reaches the section doors", () => {
  it.each(CP_DOORS)(
    "a signed-out caller is asked to sign in for %s",
    async (_n, call) => {
      mockActor = null;
      expect((await call()).status).toBe(401);
      expect(writes()).toEqual([]);
    },
  );

  it.each(CP_DOORS)(
    "the owner of another product gets 404 for %s",
    async (_n, call) => {
      mockActor = ACTORS.otherExpert;
      expect((await call()).status).toBe(404);
      expect(writes()).toEqual([]);
    },
  );

  it.each(ORG_DOORS)(
    "a member without catalog.manage gets 404 for %s",
    async (_n, call) => {
      mockActor = ACTORS.member;
      expect((await call()).status).toBe(404);
      expect(writes()).toEqual([]);
    },
  );

  it.each(ORG_DOORS)(
    "a catalog manager of a suspended organisation gets 409 for %s",
    async (_n, call) => {
      mockActor = ACTORS.manager;
      mockDb.orgs.org_a = { status: "SUSPENDED", canHost: true };
      const res = await call();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        code: "ORG_NOT_ACTIVE",
        error:
          "This organization is suspended, so its products cannot be changed. Contact support to restore access.",
      });
      expect(writes()).toEqual([]);
    },
  );

  it.each(ORG_DOORS)(
    "a catalog manager of an active organisation passes %s",
    async (_n, call) => {
      mockActor = ACTORS.manager;
      expect((await call()).status).toBeLessThan(300);
    },
  );

  it("refuses another product's section or file with 404 and writes nothing", async () => {
    const foreign = [
      () =>
        renameSection(
          body("PATCH", { title: "Mine" }),
          section("dp_cp", "sec_org"),
        ),
      () => deleteSection(new Request("http://x"), section("dp_cp", "sec_org")),
      () =>
        moveFile(body("PUT", { sectionId: "sec_org" }), file("dp_cp", "as_cp")),
      () =>
        moveFile(body("PUT", { sectionId: "sec_cp" }), file("dp_cp", "as_org")),
      () => moveFile(body("PUT", { sectionId: null }), file("dp_cp", "as_org")),
    ];
    for (const call of foreign) {
      expect((await call()).status).toBe(404);
    }
    expect(mockDb.sections.find((s) => s.id === "sec_org")?.title).toBe("Org");
    expect(mockDb.assets.every((a) => a.sectionId === null)).toBe(true);
  });
});

describe("what the section doors write", () => {
  it.each(CP_DOORS)(
    "%s takes the product row lock before its first write",
    async (_n, call) => {
      expect((await call()).status).toBeLessThan(300);
      expect(mockDb.calls[0]).toBe("lock");
      expect(writes().length).toBeGreaterThan(0);
    },
  );

  it("creates a trimmed section after the highest order, and refuses one past the cap", async () => {
    const res = await createSection(
      body("POST", { title: "  Week 3 " }),
      product("dp_cp"),
    );
    expect(res.status).toBe(201);
    expect((await res.json()).data).toMatchObject({
      title: "Week 3",
      order: 4,
    });

    expect(
      (await createSection(body("POST", { title: " " }), product("dp_cp")))
        .status,
    ).toBe(400);
    expect(
      (
        await createSection(
          body("POST", { title: "x".repeat(121) }),
          product("dp_cp"),
        )
      ).status,
    ).toBe(400);

    while (
      mockDb.sections.filter((s) => s.productId === "dp_cp").length <
      DIGITAL_PRODUCT_MAX_SECTIONS
    ) {
      mockDb.sections.push({
        id: `sec_fill_${mockDb.sections.length}`,
        productId: "dp_cp",
        title: "f",
        order: 9,
      });
    }
    mockDb.calls = [];
    const full = await createSection(
      body("POST", { title: "One more" }),
      product("dp_cp"),
    );
    expect(full.status).toBe(409);
    expect((await full.json()).code).toBe("TOO_MANY_SECTIONS");
    expect(mockDb.calls).toEqual(["lock"]);
  });

  it("renames and deletes only the product's own section; a deleted section's files stay", async () => {
    mockDb.assets[0].sectionId = "sec_cp";
    expect(
      (
        await renameSection(
          body("PATCH", { title: "Basics" }),
          section("dp_cp", "sec_cp"),
        )
      ).status,
    ).toBe(200);
    expect(mockDb.sections.find((s) => s.id === "sec_cp")?.title).toBe(
      "Basics",
    );

    expect(
      (await deleteSection(new Request("http://x"), section("dp_cp", "sec_cp")))
        .status,
    ).toBe(200);
    expect(mockDb.sections.some((s) => s.id === "sec_cp")).toBe(false);
    expect(mockDb.assets.find((a) => a.id === "as_cp")).toMatchObject({
      productId: "dp_cp",
      sectionId: null,
    });
    expect(
      (await deleteSection(new Request("http://x"), section("dp_cp", "sec_cp")))
        .status,
    ).toBe(404);
  });

  it("reorders only an exact list of the product's sections", async () => {
    for (const sectionIds of [
      ["sec_cp"],
      ["sec_cp", "sec_org"],
      ["sec_cp", "sec_cp2", "sec_org"],
    ]) {
      const res = await reorderSections(
        body("POST", { sectionIds }),
        product("dp_cp"),
      );
      expect(res.status).toBe(400);
    }
    expect(
      (
        await reorderSections(
          body("POST", { sectionIds: ["sec_cp", "sec_cp"] }),
          product("dp_cp"),
        )
      ).status,
    ).toBe(400);
    expect(writes()).toEqual([]);

    const res = await reorderSections(
      body("POST", { sectionIds: ["sec_cp2", "sec_cp"] }),
      product("dp_cp"),
    );
    expect(res.status).toBe(200);
    expect(
      mockDb.sections
        .filter((s) => s.productId === "dp_cp")
        .map((s) => [s.id, s.order]),
    ).toEqual([
      ["sec_cp", 1],
      ["sec_cp2", 0],
    ]);
  });

  it("moves a file's current version and its replacement in flight together", async () => {
    expect(
      (
        await moveFile(
          body("PUT", { sectionId: "sec_cp2" }),
          file("dp_cp", "as_cp"),
        )
      ).status,
    ).toBe(200);
    expect(mockDb.assets.map((a) => [a.id, a.sectionId])).toEqual([
      ["as_cp", "sec_cp2"],
      ["as_cp_v3", "sec_cp2"],
      ["as_cp_v1", null],
      ["as_other", null],
      ["as_org", null],
    ]);
    // A retired version is not a file the seller can move.
    expect(
      (
        await moveFile(
          body("PUT", { sectionId: null }),
          file("dp_cp", "as_cp_v1"),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await moveFile(
          body("PUT", { sectionId: null }),
          file("dp_cp", "as_cp_v3"),
        )
      ).status,
    ).toBe(200);
    expect(mockDb.assets.slice(0, 2).map((a) => a.sectionId)).toEqual([
      null,
      null,
    ]);
  });

  it("purges a published product's pages after the commit, and a draft's not at all", async () => {
    await createSection(body("POST", { title: "Draft" }), product("dp_cp"));
    expect(mockRevalidatePath).not.toHaveBeenCalled();

    mockDb.products[0].status = "PUBLISHED";
    for (const [, call] of CP_DOORS) {
      mockRevalidatePath.mockClear();
      expect((await call()).status).toBeLessThan(300);
      expect(mockRevalidatePath).toHaveBeenCalledWith(
        "/explore/products/guide-1",
      );
    }
    mockRevalidatePath.mockClear();
    await renameSection(
      body("PATCH", { title: "Nope" }),
      section("dp_cp", "sec_org"),
    );
    expect(mockRevalidatePath).not.toHaveBeenCalled();
  });
});
