/**
 * @vitest-environment node
 */

/**
 * Who manages an organisation's product, through the real routes and the real
 * `requireOrgAccess`: a catalog manager of the owning organisation reaches every
 * owner door; a member without `catalog.manage`, a manager of another
 * organisation, a consultant who is not a member and a platform operator do
 * not (operators keep only their own doors, here the download bypass). The
 * organisation routes create a PUBLIC draft only while hosting organisations are
 * enabled and refuse a visibility in the body.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
type Actor = {
  id: string;
  role: "USER" | "ADMIN";
  expertProfileId: string | null;
};
const ACTORS: Record<string, Actor> = vi.hoisted(() => ({
  manager: { id: "u_mgr", role: "USER", expertProfileId: null },
  member: { id: "u_member", role: "USER", expertProfileId: null },
  otherOrg: { id: "u_other", role: "USER", expertProfileId: null },
  consultant: { id: "u_cp", role: "USER", expertProfileId: "cp_x" },
  operator: { id: "u_admin", role: "ADMIN", expertProfileId: null },
}));
// null is a signed-out caller.
let mockActor: Actor | null = vi.hoisted(() => ACTORS.manager);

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
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: <T>(fn: T) => fn,
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  digitalProductDownloadLimiter: {},
  digitalProductUploadLimiter: {},
}));
vi.mock("../../lib/storage/r2-client", () => ({
  listR2Keys: undefined,
  createR2PresignedGetUrl: () => "https://r2/signed",
}));
const mockAccess = vi.hoisted(() => ({
  entitled: false,
  mimeType: "application/pdf",
}));
vi.mock("server-only", () => ({}));
vi.mock("../../lib/digital-products/delivery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/digital-products/delivery")
  >("../../lib/digital-products/delivery")),
  recordBuyerAccess: async () => mockAccess.entitled,
}));

const orgs: Record<string, { status: string; canHost: boolean }> = vi.hoisted(
  () => ({
    org_a: { status: "ACTIVE", canHost: true },
    org_b: { status: "ACTIVE", canHost: true },
  }),
);
const memberships: Record<string, { status: string; role: string }> =
  vi.hoisted(() => ({
    "u_mgr|org_a": { status: "ACTIVE", role: "MANAGER" },
    "u_member|org_a": { status: "ACTIVE", role: "LEARNER" },
    "u_other|org_b": { status: "ACTIVE", role: "OWNER" },
  }));
const mockProduct = vi.hoisted(() => ({
  id: "dp_org",
  expertProfileId: null,
  organizationId: "org_a",
  organization: { slug: "org-a" },
  slug: "org-guide",
  title: "Org guide",
  subtitle: null,
  description: "A guide the organisation sells.",
  category: "DOCUMENT",
  pricePaise: 50_000,
  status: "DRAFT",
  visibility: "PUBLIC",
  coverImagePath: null,
  previewAssetId: null,
  allowVideoDownload: false,
  takenDownAt: null,
  takedownReason: null,
  publishedAt: null,
  archivedAt: null,
}));
const mockCreated: Array<Record<string, unknown>> = vi.hoisted(() => []);
const mockWrites: string[] = vi.hoisted(() => []);

/** Evaluates the product `where` shapes these routes send against `mockProduct` and `orgs`. */
function mockMatches(where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    switch (key) {
      case "AND":
        return (cond as Record<string, unknown>[]).every(mockMatches);
      case "OR":
        return (cond as Record<string, unknown>[]).some(mockMatches);
      case "organization": {
        const org = mockProduct.organizationId
          ? orgs[mockProduct.organizationId]
          : undefined;
        return (
          !!org &&
          Object.entries(cond as Record<string, unknown>).every(
            ([k, v]) => org[k as keyof typeof org] === v,
          )
        );
      }
      case "id":
      case "expertProfileId":
      case "organizationId":
      case "status":
      case "visibility":
      case "takenDownAt": {
        const value = mockProduct[key];
        if (cond && typeof cond === "object" && "in" in cond) {
          return (cond as { in: unknown[] }).in.includes(value);
        }
        if (cond && typeof cond === "object" && "not" in cond) {
          return value !== (cond as { not: unknown }).not;
        }
        return value === cond;
      }
      default:
        throw new Error(`unexpected where key ${key}`);
    }
  });
}

vi.mock("../../lib/prisma", () => {
  const product = {
    findUnique: async () => ({ ...mockProduct }),
    findUniqueOrThrow: async () => ({ ...mockProduct }),
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      mockMatches(where) ? { ...mockProduct } : null,
    findMany: async () => [],
    update: async () => {
      mockWrites.push("update");
      return { id: "dp_org", status: "DRAFT", updatedAt: new Date() };
    },
    updateMany: async () => {
      mockWrites.push("updateMany");
      return { count: 1 };
    },
    delete: async () => {
      mockWrites.push("delete");
      return mockProduct;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      mockCreated.push(data);
      return { id: "dp_new", slug: String(data.slug), status: "DRAFT" };
    },
  };
  const db = {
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
    digitalProduct: product,
    digitalProductAsset: {
      findMany: async () => [],
      findFirst: async () => ({
        id: "as_1",
        lineageId: "as_1",
        version: 1,
        status: "VERIFIED",
        storageKey: "products/dp_org/as_1/as_1.pdf",
        originalName: "guide.pdf",
        mimeType: mockAccess.mimeType,
        durationSeconds: 600,
        product: {
          expertProfileId: null,
          organizationId: "org_a",
          takenDownAt: null,
          allowVideoDownload: false,
        },
      }),
    },
    digitalProductPurchase: {
      groupBy: async () => [],
      findFirst: async () => null,
    },
    digitalProductPriceChange: {
      findFirst: async () => null,
      createMany: async () => {
        mockWrites.push("priceChange");
        return { count: 1 };
      },
    },
  };
  const tx = { ...db, $executeRaw: async () => 1 };
  return {
    __esModule: true,
    default: {
      ...db,
      $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
    },
  };
});

import {
  GET as getProduct,
  PATCH,
  DELETE,
} from "../../app/api/digital-products/[productId]/route";
import { POST as publish } from "../../app/api/digital-products/[productId]/publish/route";
import { POST as archive } from "../../app/api/digital-products/[productId]/archive/route";
import { POST as uploadUrl } from "../../app/api/digital-products/[productId]/assets/upload-url/route";
import { POST as reorder } from "../../app/api/digital-products/[productId]/assets/reorder/route";
import { DELETE as deleteAsset } from "../../app/api/digital-products/[productId]/assets/[assetId]/route";
import { POST as commitAsset } from "../../app/api/digital-products/[productId]/assets/[assetId]/commit/route";
import { POST as replaceAsset } from "../../app/api/digital-products/[productId]/assets/[assetId]/replace/route";
import {
  GET as uploadSession,
  DELETE as cancelUpload,
} from "../../app/api/digital-products/[productId]/assets/[assetId]/upload/route";
import { POST as uploadParts } from "../../app/api/digital-products/[productId]/assets/[assetId]/upload/parts/route";
import { POST as completeUpload } from "../../app/api/digital-products/[productId]/assets/[assetId]/upload/complete/route";
import { NextRequest } from "next/server";
import { GET as download } from "../../app/api/digital-products/[productId]/assets/[assetId]/download/route";
import { GET as play } from "../../app/api/digital-products/[productId]/assets/[assetId]/play/route";
import {
  GET as listOrgProducts,
  POST as createOrgProduct,
} from "../../app/api/organizations/[orgId]/digital-products/route";
import { managesOrgProducts } from "../../lib/digital-products/creator";

const params = { params: Promise.resolve({ productId: "dp_org" }) };
const fileParams = {
  params: Promise.resolve({ productId: "dp_org", assetId: "as_1" }),
};
const orgParams = { params: Promise.resolve({ orgId: "org_a" }) };
const json = (body: unknown) =>
  new Request("http://x", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

const OWNER_DOORS: Array<[string, () => Promise<Response>]> = [
  ["PATCH", () => PATCH(json({ title: "A new title" }), params)],
  ["DELETE", () => DELETE(new Request("http://x"), params)],
  ["publish", () => publish(new Request("http://x"), params)],
  ["archive", () => archive(new Request("http://x"), params)],
];
const nextRequest = () => new NextRequest("http://x", { method: "POST" });
// Every product write door, the owner doors and the file doors.
const WRITE_DOORS: Array<[string, () => Promise<Response>]> = [
  ...OWNER_DOORS,
  ["upload-url", () => uploadUrl(json({}), params)],
  ["reorder", () => reorder(json({}), params)],
  ["asset DELETE", () => deleteAsset(new Request("http://x"), fileParams)],
  ["commit", () => commitAsset(new Request("http://x"), fileParams)],
  ["replace", () => replaceAsset(json({}), fileParams)],
  ["upload GET", () => uploadSession(nextRequest(), fileParams)],
  ["upload DELETE", () => cancelUpload(nextRequest(), fileParams)],
  ["upload parts", () => uploadParts(nextRequest(), fileParams)],
  ["upload complete", () => completeUpload(nextRequest(), fileParams)],
];
const SUSPENDED_REFUSAL = {
  code: "ORG_NOT_ACTIVE",
  error:
    "This organization is suspended, so its products cannot be changed. Contact support to restore access.",
};

beforeEach(() => {
  process.env.ENABLE_HOST_ORGS = "true";
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
  mockCreated.length = 0;
  mockWrites.length = 0;
  mockAccess.entitled = false;
  mockAccess.mimeType = "application/pdf";
  orgs.org_a = { status: "ACTIVE", canHost: true };
  mockProduct.status = "DRAFT";
});

describe("the owner doors of an organisation's product", () => {
  it.each(OWNER_DOORS)("a catalog manager passes %s", async (_name, call) => {
    mockActor = ACTORS.manager;
    const res = await call();
    expect(res.status).toBeLessThan(300);
  });

  it.each(
    ["member", "otherOrg", "consultant", "operator"].flatMap((who) =>
      OWNER_DOORS.map(([name, call]) => [who, name, call] as const),
    ),
  )("%s is refused %s with 404 and nothing written", async (who, _n, call) => {
    mockActor = ACTORS[who];
    const res = await call();
    expect(res.status).toBe(404);
    expect(mockWrites).toEqual([]);
  });

  it.each(WRITE_DOORS)(
    "refuses a manager of a suspended organisation %s with 409 and the reason, nothing written",
    async (_name, call) => {
      mockActor = ACTORS.manager;
      orgs.org_a = { status: "SUSPENDED", canHost: true };
      const res = await call();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(SUSPENDED_REFUSAL);
      expect(mockWrites).toEqual([]);
    },
  );

  it.each(
    [null, "member", "otherOrg", "consultant", "operator"].flatMap((who) =>
      WRITE_DOORS.map(([name, call]) => [who, name, call] as const),
    ),
  )(
    "a non-manager (%s) of a suspended organisation is refused %s as before, nothing written",
    async (who, _n, call) => {
      mockActor = who ? ACTORS[who] : null;
      orgs.org_a = { status: "SUSPENDED", canHost: true };
      const res = await call();
      // A signed-out caller is asked to sign in; nobody else learns of the product or the suspension.
      expect(res.status).toBe(who ? 404 : 401);
      expect(mockWrites).toEqual([]);
    },
  );

  it.each([
    ["deactivated", { status: "DEACTIVATED", canHost: true }],
    ["not hosting", { status: "ACTIVE", canHost: false }],
  ])(
    "refuses a manager of an organisation that is %s with 404, nothing written",
    async (_c, org) => {
      mockActor = ACTORS.manager;
      orgs.org_a = org;
      for (const [, call] of WRITE_DOORS) {
        expect((await call()).status).toBe(404);
      }
      expect(mockWrites).toEqual([]);
    },
  );

  it("refuses publishing while hosting organisations are off", async () => {
    mockActor = ACTORS.manager;
    delete process.env.ENABLE_HOST_ORGS;
    const res = await publish(new Request("http://x"), params);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("HOST_ORGS_DISABLED");
    expect(mockWrites).toEqual([]);
  });
});

describe("the owner view and the owner arm of download", () => {
  it("a catalog manager gets the owner view; the others get the public one", async () => {
    mockActor = ACTORS.manager;
    const owner = await (
      await getProduct(new Request("http://x"), params)
    ).json();
    expect(owner.data.buyerCount).toBe(0);
    for (const who of ["member", "otherOrg", "consultant", "operator"]) {
      mockActor = ACTORS[who];
      const res = await getProduct(new Request("http://x"), params);
      // A draft is not public, so anyone but its manager is told it is not found.
      expect(res.status).toBe(404);
    }
  });

  it("a catalog manager of a suspended organisation keeps the owner view", async () => {
    mockActor = ACTORS.manager;
    orgs.org_a = { status: "SUSPENDED", canHost: true };
    const res = await getProduct(new Request("http://x"), params);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({
      buyerCount: 0,
      assets: [],
    });
  });

  it("a catalog manager and an operator download without a purchase; others need one", async () => {
    for (const who of ["manager", "operator"]) {
      mockActor = ACTORS[who];
      expect((await download(new Request("http://x"), fileParams)).status).toBe(
        302,
      );
    }
    for (const who of ["member", "otherOrg", "consultant"]) {
      mockActor = ACTORS[who];
      const res = await download(new Request("http://x"), fileParams);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("NOT_ENTITLED");
    }
  });

  it("keeps a buyer's download and play after the organisation is deactivated", async () => {
    orgs.org_a = { status: "DEACTIVATED", canHost: true };
    mockActor = ACTORS.member;
    mockAccess.entitled = true;
    expect((await download(new Request("http://x"), fileParams)).status).toBe(
      302,
    );
    mockAccess.mimeType = "video/mp4";
    const played = await play(new Request("http://x"), fileParams);
    expect(played.status).toBe(200);
    expect((await played.json()).url).toBe("https://r2/signed");
  });

  it("the cover authoriser's check admits only a catalog manager", async () => {
    mockActor = ACTORS.manager;
    await expect(managesOrgProducts("org_a", "write")).resolves.toBe(true);
    for (const who of ["member", "otherOrg", "consultant", "operator"]) {
      mockActor = ACTORS[who];
      await expect(managesOrgProducts("org_a", "write")).resolves.toBe(false);
    }
  });
});

describe("the public answer of a published organisation product", () => {
  const PUBLIC_VIEWERS = [null, "member", "otherOrg", "consultant", "operator"];

  it("is the public listing while its organisation may sell", async () => {
    mockProduct.status = "PUBLISHED";
    for (const who of PUBLIC_VIEWERS) {
      mockActor = who ? ACTORS[who] : null;
      const res = await getProduct(new Request("http://x"), params);
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data.title).toBe("Org guide");
      expect(data).not.toHaveProperty("buyerCount");
    }
  });

  it.each([
    ["suspended", { status: "SUSPENDED", canHost: true }],
    ["not hosting", { status: "ACTIVE", canHost: false }],
  ])(
    "is not found when its organisation is %s, as on the public pages",
    async (_c, org) => {
      mockProduct.status = "PUBLISHED";
      orgs.org_a = org;
      for (const who of PUBLIC_VIEWERS) {
        mockActor = who ? ACTORS[who] : null;
        const res = await getProduct(new Request("http://x"), params);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({
          error: "Product not found",
          code: "NOT_FOUND",
        });
      }
    },
  );

  it("is not found while hosting organisations are off", async () => {
    mockProduct.status = "PUBLISHED";
    delete process.env.ENABLE_HOST_ORGS;
    mockActor = null;
    expect((await getProduct(new Request("http://x"), params)).status).toBe(
      404,
    );
  });

  it("leaves a suspended organisation's manager the owner view", async () => {
    mockProduct.status = "PUBLISHED";
    orgs.org_a = { status: "SUSPENDED", canHost: true };
    mockActor = ACTORS.manager;
    const res = await getProduct(new Request("http://x"), params);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ buyerCount: 0 });
  });
});

describe("/api/organizations/[orgId]/digital-products", () => {
  it("creates a PUBLIC draft the organisation owns, for a catalog manager", async () => {
    mockActor = ACTORS.manager;
    const res = await createOrgProduct(
      json({
        title: "Org guide",
        description: "A guide the organisation sells.",
        category: "DOCUMENT",
        pricePaise: 50_000,
      }),
      orgParams,
    );
    expect(res.status).toBe(201);
    expect(mockCreated).toEqual([
      expect.objectContaining({
        organizationId: "org_a",
        status: "DRAFT",
        pricePaise: 50_000,
      }),
    ]);
    expect(mockCreated[0]).not.toHaveProperty("expertProfileId");
    expect(mockCreated[0]).not.toHaveProperty("visibility");
  });

  it("refuses a visibility in the body", async () => {
    mockActor = ACTORS.manager;
    const res = await createOrgProduct(
      json({
        title: "Org guide",
        description: "A guide the organisation sells.",
        category: "DOCUMENT",
        pricePaise: 50_000,
        visibility: "ORG_ONLY",
      }),
      orgParams,
    );
    expect(res.status).toBe(400);
    expect(mockCreated).toEqual([]);
  });

  it("refuses creation while hosting organisations are off", async () => {
    mockActor = ACTORS.manager;
    delete process.env.ENABLE_HOST_ORGS;
    const res = await createOrgProduct(
      json({
        title: "Org guide",
        description: "A guide the organisation sells.",
        category: "DOCUMENT",
        pricePaise: 50_000,
      }),
      orgParams,
    );
    expect(res.status).toBe(409);
    expect(mockCreated).toEqual([]);
  });

  it("refuses everyone but a catalog manager, and the operator may only list", async () => {
    for (const who of ["member", "otherOrg", "consultant", "operator"]) {
      mockActor = ACTORS[who];
      const res = await createOrgProduct(
        json({
          title: "Org guide",
          description: "A guide the organisation sells.",
          category: "DOCUMENT",
          pricePaise: 50_000,
        }),
        orgParams,
      );
      expect(res.status).toBe(403);
    }
    expect(mockCreated).toEqual([]);
    for (const who of ["member", "otherOrg", "consultant"]) {
      mockActor = ACTORS[who];
      expect(
        (await listOrgProducts(new Request("http://x"), orgParams)).status,
      ).toBe(403);
    }
    mockActor = ACTORS.operator;
    expect(
      (await listOrgProducts(new Request("http://x"), orgParams)).status,
    ).toBe(200);
  });
});
