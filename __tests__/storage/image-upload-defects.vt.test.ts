/**
 * @vitest-environment node
 */

/**
 * The defects the direct image upload closes: SVG in the organisation bucket,
 * an external logo URL through the org PATCH, an unauthenticated display-image
 * read, and the multipart handlers that took image bytes without a byte check.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async () => null),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      org: {
        id: "org_1",
        status: "ACTIVE",
        canSponsor: false,
        dataResidencyRegion: "IN",
      },
      member: { id: "mem_1", role: "OWNER" },
    };
  }),
}));
vi.mock("@/lib/data/public-cache", () => ({
  purgeOrgSurfaces: vi.fn(),
  purgeDigitalProductSurfaces: vi.fn(),
}));

const orgUpdate = vi.hoisted(() =>
  vi.fn(async function (args: { data: object }) {
    return {
      id: "org_1",
      slug: "acme",
      ...args.data,
    };
  }),
);
const auditCreate = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        organization: {
          findUnique: async () => ({
            slug: "acme",
            version: 1,
            canSponsor: true,
            canHost: false,
            streamRecordingRetentionDays: null,
            billingAccount: null,
          }),
          update: orgUpdate,
        },
        orgAuditLog: { create: auditCreate },
      }),
  },
}));

import { NextRequest } from "next/server";

import { BUCKET_POLICIES } from "@/lib/storage/bucket-policies";
import { PATCH } from "@/app/api/organizations/[orgId]/route";
import * as displayImageRoute from "@/app/api/user/profile-display-image/route";
import * as profileImageRoute from "@/app/api/user/profile-image/route";
import * as planImageRoute from "@/app/api/plans/image/route";
import * as brandingRoute from "@/app/api/organizations/[orgId]/branding/[asset]/route";

const patch = (body: unknown) =>
  PATCH(
    new NextRequest("https://x.test/api/organizations/org_1", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ orgId: "org_1" }) },
  );

beforeEach(() => vi.clearAllMocks());

describe("organization-images", () => {
  it("does not accept SVG", () => {
    expect(
      BUCKET_POLICIES["organization-images"].allowedMimeTypes,
    ).not.toContain("image/svg+xml");
  });
});

describe("org PATCH", () => {
  it("refuses a body whose only field is an external logo URL", async () => {
    const res = await patch({ logo: "https://evil.example/logo.png" });
    expect(res.status).toBe(400);
    expect(orgUpdate).not.toHaveBeenCalled();
  });

  it("never writes an external logo or banner URL sent beside another field", async () => {
    const res = await patch({
      description: "About us",
      logo: "https://evil.example/logo.png",
      bannerImage: "https://evil.example/banner.png",
    });
    expect(res.status).toBe(200);
    const written = JSON.stringify(orgUpdate.mock.calls[0][0]);
    expect(written).toContain("About us");
    expect(written).not.toContain("evil.example");
    expect(JSON.stringify(auditCreate.mock.calls)).not.toContain(
      "evil.example",
    );
  });
});

describe("image routes", () => {
  it("no longer serves any user's display image without a session", () => {
    expect("GET" in displayImageRoute).toBe(false);
  });

  it.each([
    ["profile-image", profileImageRoute],
    ["profile-display-image", displayImageRoute],
    ["plans/image", planImageRoute],
    ["branding/[asset]", brandingRoute],
  ])("%s takes no multipart upload and keeps its DELETE", (_name, route) => {
    expect("POST" in route).toBe(false);
    expect(route.DELETE).toEqual(expect.any(Function));
  });
});
