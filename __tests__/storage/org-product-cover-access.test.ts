/**
 * @jest-environment node
 */

/**
 * Who may set or remove a product's cover, through the real
 * `POST /api/uploads/image/upload-url` and `/commit` (target PLAN_COVER) and
 * `DELETE /api/plans/image`, with the real `canManagePlanImage` and
 * `requireOrgAccess`: an organisation's product takes a catalog manager of
 * that organisation only; a consultant's product takes its consultant only.
 * A member without `catalog.manage`, another organisation's manager and a
 * stranger are refused before anything is minted, written or removed.
 */

type Actor = { id: string; role: "USER"; consultantProfileId: string | null };
const ACTORS: Record<string, Actor> = {
  manager: { id: "u_mgr", role: "USER", consultantProfileId: null },
  member: { id: "u_member", role: "USER", consultantProfileId: null },
  otherOrg: { id: "u_other", role: "USER", consultantProfileId: null },
  consultantOwner: {
    id: "u_cp_owner",
    role: "USER",
    consultantProfileId: "cp_owner",
  },
  stranger: { id: "u_x", role: "USER", consultantProfileId: null },
};
let mockActor: Actor = ACTORS.manager;

jest.mock("server-only", () => ({}));
jest.mock("@/lib/auth-server", () => ({
  getSession: async () => ({ user: mockActor }),
}));
jest.mock("@/lib/auth-session-lookup", () => ({
  __esModule: true,
  lookupSession: async () => ({
    kind: "found",
    session: { user: { ...mockActor, twoFactorEnabled: true } },
  }),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: jest.fn(async () => null),
  documentUploadUrlLimiter: {},
  documentCommitLimiter: {},
}));
jest.mock("@/lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
const mockCreate = jest.fn();
const mockCommit = jest.fn();
const mockRemove = jest.fn();
jest.mock("@/lib/storage/image-upload", () => ({
  createImageUpload: (...a: unknown[]) => mockCreate(...a),
  commitImageUpload: (...a: unknown[]) => mockCommit(...a),
  removeImage: (...a: unknown[]) => mockRemove(...a),
}));
jest.mock("@/lib/storage/r2-client", () => ({}));

const PRODUCTS: Record<
  string,
  {
    organizationId: string | null;
    consultantProfile: { userId: string } | null;
  }
> = {
  dp_org: { organizationId: "org_a", consultantProfile: null },
  dp_cp: { organizationId: null, consultantProfile: { userId: "u_cp_owner" } },
};
const MEMBERS: Record<string, { status: string; role: string }> = {
  "u_mgr|org_a": { status: "ACTIVE", role: "MANAGER" },
  "u_member|org_a": { status: "ACTIVE", role: "LEARNER" },
  "u_other|org_b": { status: "ACTIVE", role: "OWNER" },
};
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        PRODUCTS[where.id] ?? null,
    },
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        status: "ACTIVE",
        canHost: true,
        canSponsor: false,
        billingAccount: null,
      }),
    },
    membership: {
      findUnique: async ({
        where,
      }: {
        where: {
          userId_organizationId: { userId: string; organizationId: string };
        };
      }) => {
        const { userId, organizationId } = where.userId_organizationId;
        const m = MEMBERS[`${userId}|${organizationId}`];
        return m ? { id: `m_${userId}`, userId, organizationId, ...m } : null;
      },
    },
  },
}));

import { NextRequest } from "next/server";
import { POST as uploadUrl } from "@/app/api/uploads/image/upload-url/route";
import { POST as commit } from "@/app/api/uploads/image/commit/route";
import { DELETE as removeCover } from "@/app/api/plans/image/route";

const KEY = "11111111-2222-4333-8444-555555555555";
const request = (method: string, body: unknown) =>
  new Request("http://x.test/api/uploads/image", {
    method,
    body: JSON.stringify(body),
  });
const cover = (planId: string) => ({
  target: "PLAN_COVER",
  planType: "digital-products",
  planId,
});

/** The three cover doors' statuses for one actor and product. */
async function doors(planId: string) {
  const minted = await uploadUrl(
    request("POST", {
      ...cover(planId),
      mimeType: "image/png",
      sizeBytes: 1024,
    }),
  );
  const committed = await commit(
    request("POST", { ...cover(planId), path: `plans/${planId}/${KEY}.png` }),
  );
  const removed = await removeCover(
    new NextRequest("http://x.test/api/plans/image", {
      method: "DELETE",
      body: JSON.stringify({ planType: "digital-products", planId }),
    }),
  );
  return [minted.status, committed.status, removed.status];
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ENABLE_HOST_ORGS = "true";
  mockCreate.mockResolvedValue({
    ok: true,
    path: `plans/x/${KEY}.png`,
    signedUrl: "https://proj.supabase.co/storage/v1/object/upload/sign/x",
    token: "tok",
    mimeType: "image/png",
  });
  mockCommit.mockResolvedValue({ ok: true, url: "https://cdn/x.png" });
  mockRemove.mockResolvedValue({ ok: true });
});

describe("an organisation's product cover", () => {
  it("a catalog manager uploads, replaces and removes it", async () => {
    mockActor = ACTORS.manager;
    expect(await doors("dp_org")).toEqual([200, 200, 200]);
    expect(mockCreate).toHaveBeenCalledWith(
      { target: "PLAN_COVER", planType: "digital-products", planId: "dp_org" },
      expect.anything(),
    );
    expect(mockCommit).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledTimes(1);
  });

  it.each(["member", "otherOrg", "consultantOwner", "stranger"])(
    "%s is refused at every door",
    async (who) => {
      mockActor = ACTORS[who];
      expect(await doors("dp_org")).toEqual([403, 403, 403]);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockCommit).not.toHaveBeenCalled();
      expect(mockRemove).not.toHaveBeenCalled();
    },
  );
});

describe("a consultant's product cover (unchanged)", () => {
  it("its consultant uploads, replaces and removes it", async () => {
    mockActor = ACTORS.consultantOwner;
    expect(await doors("dp_cp")).toEqual([200, 200, 200]);
  });

  it.each(["manager", "member", "stranger"])(
    "%s is refused at every door",
    async (who) => {
      mockActor = ACTORS[who];
      expect(await doors("dp_cp")).toEqual([403, 403, 403]);
      expect(mockCreate).not.toHaveBeenCalled();
    },
  );
});
