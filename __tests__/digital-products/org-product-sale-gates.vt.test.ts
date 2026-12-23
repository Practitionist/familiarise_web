/**
 * @vitest-environment node
 */

/**
 * The sale gates for an organisation's product: `checkProductForSale` (purchase
 * and claim), `digitalProductDiscoverableWhere` (every public list) and
 * `lockDeliverableDigitalProduct` (settle and claim, under the row lock) sell
 * it only while hosting organisations are enabled and the organisation is
 * ACTIVE and hosts; a catalog manager cannot buy it, another member can. A
 * consultant's product is unchanged. The where clauses are evaluated against
 * the rows, so a gate that names a wrong field fails here.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
type Org = { status: string; canHost: boolean };
type Row = {
  id: string;
  expertProfileId: string | null;
  organizationId: string | null;
  visibility: string;
  status: string;
  takenDownAt: Date | null;
  pricePaise: number;
  verifiedFiles: number;
};
const mockOrgs: Record<string, Org> = vi.hoisted(() => ({}));
const mockMembers: Record<string, { status: string; role: string }> =
  vi.hoisted(() => ({}));
let mockRow: Row;

/** A small evaluator for the where shapes the gates use; an unknown key throws. */
function mockMatches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    switch (key) {
      case "AND":
        return (cond as Record<string, unknown>[]).every((w) =>
          mockMatches(row, w),
        );
      case "OR":
        return (cond as Record<string, unknown>[]).some((w) =>
          mockMatches(row, w),
        );
      case "id":
      case "takenDownAt":
      case "expertProfileId":
      case "organizationId":
      case "status":
      case "visibility": {
        const value = row[key as keyof Row];
        if (cond === null) return value === null;
        if (typeof cond === "object" && cond && "not" in cond) {
          return (cond as { not: unknown }).not === null
            ? value !== null
            : value !== (cond as { not: unknown }).not;
        }
        if (typeof cond === "object" && cond && "in" in cond) {
          return (cond as { in: unknown[] }).in.includes(value);
        }
        return value === cond;
      }
      case "assets":
        return row.verifiedFiles > 0;
      case "organization": {
        const org = row.organizationId ? mockOrgs[row.organizationId] : null;
        if (!org) return false;
        const want = cond as Partial<Org>;
        return Object.entries(want).every(
          ([k, v]) => org[k as keyof Org] === v,
        );
      }
      default:
        throw new Error(`unexpected where key ${key}`);
    }
  });
}

vi.mock("../../lib/prisma", () => {
  const digitalProduct = {
    findUnique: async () => ({
      ...mockRow,
      organization: mockRow.organizationId
        ? (mockOrgs[mockRow.organizationId] ?? null)
        : null,
    }),
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      mockMatches(mockRow, where)
        ? {
            id: mockRow.id,
            expertProfileId: mockRow.expertProfileId,
            organizationId: mockRow.organizationId,
          }
        : null,
  };
  // The seller swap under the product lock matches by the same organisation where.
  const organization = {
    updateMany: async ({
      where: { id, ...want },
    }: {
      where: { id: string } & Partial<Org>;
    }) => {
      const org = mockOrgs[id];
      const hit =
        !!org &&
        Object.entries(want).every(([k, v]) => org[k as keyof Org] === v);
      return { count: hit ? 1 : 0 };
    },
  };
  const membership = {
    findUnique: async ({
      where,
    }: {
      where: {
        userId_organizationId: { userId: string; organizationId: string };
      };
    }) => {
      const { userId, organizationId } = where.userId_organizationId;
      return mockMembers[`${userId}|${organizationId}`] ?? null;
    },
    findFirst: async () => null,
  };
  const db = {
    digitalProduct,
    orgMembership: membership,
    organization,
    $executeRaw: async () => 1,
  };
  return {
    __esModule: true,
    default: {
      ...db,
      $transaction: (cb: (tx: typeof db) => unknown) => cb(db),
    },
  };
});

import prisma, { type Tx } from "../../lib/prisma";
import { checkProductForSale } from "../../lib/digital-products/sale";
import { digitalProductDiscoverableWhere } from "../../lib/api/plans/visibility";
import { lockDeliverableDigitalProduct } from "../../lib/digital-products/product-lock";

const buyer = { id: "u_buyer", expertProfileId: null };
const lock = () =>
  prisma.$transaction((tx) =>
    lockDeliverableDigitalProduct(tx as unknown as Tx, "dp_1"),
  );
const discoverable = () =>
  mockMatches(
    mockRow,
    digitalProductDiscoverableWhere() as Record<string, unknown>,
  );

function orgProduct(): Row {
  return {
    id: "dp_1",
    expertProfileId: null,
    organizationId: "org_a",
    visibility: "PUBLIC",
    status: "PUBLISHED",
    takenDownAt: null,
    pricePaise: 50_000,
    verifiedFiles: 1,
  };
}

beforeEach(() => {
  process.env.ENABLE_HOST_ORGS = "true";
  mockOrgs.org_a = { status: "ACTIVE", canHost: true };
  for (const k of Object.keys(mockMembers)) delete mockMembers[k];
  mockRow = orgProduct();
});

describe("an organisation's product", () => {
  it("is for sale, discoverable and deliverable while its organisation may sell", async () => {
    await expect(checkProductForSale("dp_1", buyer)).resolves.toMatchObject({
      ok: true,
    });
    expect(discoverable()).toBe(true);
    await expect(lock()).resolves.toBe("DELIVERABLE");
  });

  it.each([
    [
      "hosting organisations are off",
      () => delete process.env.ENABLE_HOST_ORGS,
    ],
    [
      "the organisation is not ACTIVE",
      () =>
        (mockOrgs.org_a = { status: "PENDING_VERIFICATION", canHost: true }),
    ],
    [
      "the organisation was deactivated",
      () => (mockOrgs.org_a = { status: "DEACTIVATED", canHost: true }),
    ],
    [
      "the organisation does not host",
      () => (mockOrgs.org_a = { status: "ACTIVE", canHost: false }),
    ],
  ])(
    "is not for sale, not discoverable and not deliverable when %s",
    async (_c, set) => {
      set();
      await expect(checkProductForSale("dp_1", buyer)).resolves.toEqual({
        ok: false,
        code: "NOT_FOR_SALE",
      });
      expect(discoverable()).toBe(false);
      await expect(lock()).resolves.toBe("NOT_SELLING");
    },
  );

  it("with neither owner is never sold", async () => {
    mockRow = { ...orgProduct(), organizationId: null };
    await expect(checkProductForSale("dp_1", buyer)).resolves.toEqual({
      ok: false,
      code: "NOT_FOR_SALE",
    });
    expect(discoverable()).toBe(false);
    await expect(lock()).resolves.toBe("NOT_SELLING");
  });

  it("cannot be bought by its organisation's catalog manager; another member can", async () => {
    mockMembers["u_buyer|org_a"] = { status: "ACTIVE", role: "MANAGER" };
    await expect(checkProductForSale("dp_1", buyer)).resolves.toEqual({
      ok: false,
      code: "OWN_PRODUCT",
    });
    mockMembers["u_buyer|org_a"] = { status: "ACTIVE", role: "LEARNER" };
    await expect(checkProductForSale("dp_1", buyer)).resolves.toMatchObject({
      ok: true,
    });
    mockMembers["u_buyer|org_a"] = { status: "SUSPENDED", role: "OWNER" };
    await expect(checkProductForSale("dp_1", buyer)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("without a verified file is not deliverable, as before", async () => {
    mockRow = { ...orgProduct(), verifiedFiles: 0 };
    await expect(lock()).resolves.toBe("NO_DELIVERABLE");
  });
});

describe("a consultant's product (unchanged)", () => {
  beforeEach(() => {
    mockRow = {
      ...orgProduct(),
      expertProfileId: "cp_1",
      organizationId: null,
    };
  });

  it("sells whatever the host-org flag says", async () => {
    delete process.env.ENABLE_HOST_ORGS;
    await expect(checkProductForSale("dp_1", buyer)).resolves.toMatchObject({
      ok: true,
    });
    expect(discoverable()).toBe(true);
    await expect(lock()).resolves.toBe("DELIVERABLE");
  });

  it("is still the owner's own product", async () => {
    await expect(
      checkProductForSale("dp_1", { id: "u_cp", expertProfileId: "cp_1" }),
    ).resolves.toEqual({ ok: false, code: "OWN_PRODUCT" });
  });
});
