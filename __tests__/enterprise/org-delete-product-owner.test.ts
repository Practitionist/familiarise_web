/**
 * @vitest-environment node
 */

/**
 * An organisation that owns any digital product is soft-deactivated on DELETE,
 * never hard-deleted: the product's organisation link and the owner CHECK need
 * the row, and a buyer's entitlement outlives the organisation. An organisation
 * with no product and no money history still hard-deletes. A soft delete takes
 * its products off sale, so the public listings are purged once it commits.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      error: null,
      member: { id: "mem_1", role: "OWNER", userId: "owner_1" },
      session: { user: { id: "owner_1", name: "Asha Rao", email: null } },
    };
  }),
}));
// Records whether the delete had committed when the purge ran.
const mockPurgeOrgSurfaces = vi.hoisted(() =>
  vi.fn((..._slugs: unknown[]) => world.committed),
);
vi.mock("../../lib/data/public-cache", () => ({
  purgeOrgSurfaces: (...slugs: unknown[]) => mockPurgeOrgSurfaces(...slugs),
}));
const mockStageBell = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _args: unknown) => null),
);
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: (tx: unknown, args: unknown) => mockStageBell(tx, args),
}));
const mockStageEmail = vi.hoisted(() =>
  vi.fn(async function (_args: unknown, _tx: unknown) {
    return {
      list: [],
    };
  }),
);
vi.mock("../../lib/email/senders/onboarding", () => ({
  stageOrgMembershipChangedEmail: (args: unknown, tx: unknown) =>
    mockStageEmail(args, tx),
}));

type Org = { id: string; slug: string; status: string; deletedAt: Date | null };
type Product = {
  id: string;
  organizationId: string | null;
  expertProfileId: string | null;
  status: string;
  pricePaise: number;
};
type Purchase = {
  id: string;
  productId: string;
  buyerId: string;
  status: string;
  amountPaise: number;
  firstDownloadedAt: Date | null;
  createdAt: Date;
};

const world = vi.hoisted(() => ({
  committed: false,
  orgs: [] as Org[],
  products: [] as Product[],
  purchases: [] as Purchase[],
}));

const zeroCounts = vi.hoisted(() => ({
  contracts: 0,
  invoices: 0,
  purchaseOrders: 0,
  earnings: 0,
  payouts: 0,
}));

const managers = vi.hoisted(() => [
  { id: "mem_1", userId: "owner_1", role: "OWNER" },
  { id: "mem_2", userId: "manager_2", role: "MANAGER" },
  { id: "mem_3", userId: "maintainer_3", role: "MAINTAINER" },
]);
const mockDb = vi.hoisted(() => ({
  orgMembership: {
    findMany: vi.fn(
      async ({
        where,
      }: {
        where: { role: { in: string[] }; userId: { not: string } };
      }) =>
        managers.filter(
          (m) =>
            where.role.in.includes(m.role) && m.userId !== where.userId.not,
        ),
    ),
  },
  organization: {
    findUnique: async ({ where }: { where: { id: string } }) => {
      const org = world.orgs.find((o) => o.id === where.id);
      return org
        ? {
            name: "Acme Learning",
            deletedAt: org.deletedAt,
            billingAccount: null,
            _count: zeroCounts,
          }
        : null;
    },
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const org = world.orgs.find((o) => o.id === where.id);
      if (!org) throw new Error("none");
      return {
        _count: zeroCounts,
        billingAccountId: null,
        name: "Acme Learning",
        slug: org.slug,
      };
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; status: { in: string[] } };
      data: Partial<Org>;
    }) => {
      const hit = world.orgs.filter(
        (o) => o.id === where.id && where.status.in.includes(o.status),
      );
      hit.forEach((o) => Object.assign(o, data));
      return { count: hit.length };
    },
    // The foreign key sets the product's organisation to NULL; the owner CHECK then refuses an ownerless row.
    delete: async ({ where }: { where: { id: string } }) => {
      for (const p of world.products) {
        if (p.organizationId === where.id && p.expertProfileId === null) {
          throw new Error(
            'new row for relation "DigitalProduct" violates check constraint "digital_product_one_owner"',
          );
        }
      }
      world.orgs = world.orgs.filter((o) => o.id !== where.id);
      return { id: where.id };
    },
  },
  digitalProduct: {
    count: async ({ where }: { where: { organizationId: string } }) =>
      world.products.filter((p) => p.organizationId === where.organizationId)
        .length,
  },
  digitalProductPurchase: {
    findFirst: async ({
      where,
    }: {
      where: { productId: string; buyerId: string; status: string };
    }) =>
      world.purchases.find(
        (p) =>
          p.productId === where.productId &&
          p.buyerId === where.buyerId &&
          p.status === where.status,
      ) ?? null,
  },
  payment: { count: async () => 0 },
  billingSubscription: {
    updateMany: async () => ({ count: 0 }),
    findFirst: async () => null,
  },
  organizationInvoice: { count: async () => 0 },
  overageEvent: { count: async () => 0 },
  meeting: { findMany: async () => [] },
  $executeRaw: vi.fn(async (..._args: unknown[]) => 0),
  orgAuditLog: {
    create: vi.fn(async function () {
      return {};
    }),
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  chatChannelDirtyMark: { createMany: vi.fn() },
  organizationPayoutAccount: { deleteMany: async () => ({ count: 0 }) },
  rateCard: { deleteMany: async () => ({ count: 0 }) },
}));

// Resolved per access: the factory is hoisted above `mockDb`.
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_target, key: string) =>
        key === "$transaction"
          ? async (fn: (tx: typeof mockDb) => Promise<unknown>) => {
              const result = await fn(mockDb);
              world.committed = true;
              return result;
            }
          : mockDb[key as keyof typeof mockDb],
    },
  ),
}));

import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { DELETE } from "../../app/api/organizations/[orgId]/route";
import { findDigitalProductEntitlement } from "../../lib/payments/digital-product-entitlement";

function del() {
  return DELETE(
    new NextRequest("https://x.test/api/organizations/org_1", {
      method: "DELETE",
    }),
    { params: Promise.resolve({ orgId: "org_1" }) },
  );
}

function product(overrides: Partial<Product>): Product {
  return {
    id: "dp_1",
    organizationId: "org_1",
    expertProfileId: null,
    status: "DRAFT",
    pricePaise: 50_000,
    ...overrides,
  };
}

beforeEach(() => {
  mockPurgeOrgSurfaces.mockClear();
  world.committed = false;
  world.orgs = [
    { id: "org_1", slug: "acme", status: "ACTIVE", deletedAt: null },
  ];
  world.products = [];
  world.purchases = [];
});

describe("DELETE /api/organizations/[orgId] for an organisation that owns products", () => {
  it("soft-deactivates an organisation whose only product is a draft", async () => {
    world.products = [product({ status: "DRAFT" })];

    const res = await del();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ softDeleted: true });
    expect(world.orgs[0]).toMatchObject({ status: "DEACTIVATED" });
    expect(world.orgs[0].deletedAt).toBeInstanceOf(Date);
    expect(world.products[0].organizationId).toBe("org_1");
  });

  it("tells the other catalogue managers, once each, that it was deactivated", async () => {
    world.products = [product({ status: "PUBLISHED" })];

    expect((await del()).status).toBe(200);

    expect(mockStageBell).toHaveBeenCalledTimes(1);
    expect(mockStageBell).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        workflowId: "org-deactivated",
        recipients: ["manager_2", "maintainer_3"],
        payload: expect.objectContaining({
          orgName: "Acme Learning",
          deactivatedByName: "Asha Rao",
        }),
        dedupeKey: "org-deactivated:org_1",
      }),
    );
    expect(mockStageEmail.mock.calls.map(([args]) => args)).toEqual([
      expect.objectContaining({ userId: "manager_2", kind: "ORG_DEACTIVATED" }),
      expect.objectContaining({
        userId: "maintainer_3",
        kind: "ORG_DEACTIVATED",
      }),
    ]);
    // A second DELETE is refused by the status CAS, so nothing is told twice.
    await del();
    expect(mockStageBell).toHaveBeenCalledTimes(1);
  });

  it("soft-deactivates an organisation whose free product was claimed, and the buyer keeps it", async () => {
    world.products = [product({ status: "PUBLISHED", pricePaise: 0 })];
    world.purchases = [
      {
        id: "dpp_1",
        productId: "dp_1",
        buyerId: "buyer_1",
        status: "SUCCEEDED",
        amountPaise: 0,
        firstDownloadedAt: null,
        createdAt: new Date("2026-11-01T00:00:00Z"),
      },
    ];

    const res = await del();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ softDeleted: true });
    expect(world.orgs[0]).toMatchObject({ status: "DEACTIVATED" });
    await expect(
      findDigitalProductEntitlement(
        prisma as unknown as Parameters<
          typeof findDigitalProductEntitlement
        >[0],
        "dp_1",
        "buyer_1",
      ),
    ).resolves.toMatchObject({ id: "dpp_1", amountPaise: 0 });
  });

  it("purges the organisation's page and the product listing after the soft delete commits", async () => {
    world.products = [product({ status: "PUBLISHED" })];

    const res = await del();

    expect(res.status).toBe(200);
    expect(mockPurgeOrgSurfaces).toHaveBeenCalledTimes(1);
    expect(mockPurgeOrgSurfaces).toHaveBeenCalledWith("acme");
    expect(mockPurgeOrgSurfaces.mock.results[0].value).toBe(true);
  });

  it("purges nothing when the soft delete is refused", async () => {
    world.products = [product({ status: "PUBLISHED" })];
    world.orgs[0].status = "DEACTIVATED";

    const res = await del();

    expect(res.status).toBe(409);
    expect(mockPurgeOrgSurfaces).not.toHaveBeenCalled();
  });

  it("still hard-deletes an organisation with no product and no money history", async () => {
    const res = await del();

    expect(res.status).toBe(204);
    expect(world.orgs).toHaveLength(0);
  });

  it("opens the audit-log purge flag in the transaction before it deletes the shell's audit rows", async () => {
    await del();

    const [strings] = mockDb.$executeRaw.mock.calls[0] as unknown as [string[]];
    expect(strings.join("?")).toContain(
      "set_config('familiarise.org_audit_purge', 'on', true)",
    );
    expect(mockDb.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mockDb.orgAuditLog.deleteMany.mock.invocationCallOrder[0],
    );
  });
});
