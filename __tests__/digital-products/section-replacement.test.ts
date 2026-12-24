/**
 * @vitest-environment node
 */

/**
 * A replaced file keeps its section: the replacement's PENDING row is created
 * under the product lock with the replaced row's section, so once it verifies
 * the buyer still finds it under that heading.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u_owner", expertProfileId: "cp_owner" } },
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  digitalProductUploadLimiter: {},
}));
vi.mock("../../lib/storage/r2-client", () => ({
  createR2PresignedPutUrl: () => "https://r2/put",
  R2_CREATE_ONLY_HEADER: { "If-None-Match": "*" },
  createR2MultipartUpload: vi.fn(),
  abortR2MultipartUpload: vi.fn(),
}));

const mockCreate = vi.hoisted(() =>
  vi.fn(async ({ data }: { data: object }) => data),
);
vi.mock("../../lib/prisma", () => {
  const assets = {
    findMany: async () => [],
    // The replaced file, as the reservation's select reads it.
    findFirst: async () => ({
      id: "as_v1",
      lineageId: "lin_1",
      order: 2,
      sectionId: "sec_week1",
    }),
    aggregate: async () => ({ _max: { version: 1 } }),
    create: (...a: [{ data: object }]) => mockCreate(...a),
  };
  const tx = {
    $executeRaw: async () => 1,
    digitalProduct: {
      findUnique: async () => ({ category: "VIDEO", takenDownAt: null }),
    },
    digitalProductAsset: assets,
  };
  return {
    __esModule: true,
    default: {
      $transaction: (cb: (t: typeof tx) => unknown) => cb(tx),
      digitalProductAsset: assets,
      digitalProduct: {
        findFirst: async () => ({
          id: "dp_1",
          expertProfileId: "cp_owner",
          organizationId: null,
          organization: null,
          slug: "course-1",
          status: "PUBLISHED",
          category: "VIDEO",
          takenDownAt: null,
        }),
      },
    },
  };
});

import { POST as replace } from "../../app/api/digital-products/[productId]/assets/[assetId]/replace/route";
import {
  buyerFileView,
  type BuyerAssetRow,
} from "../../lib/digital-products/buyer-files";
import { groupFilesBySection } from "../../lib/digital-products/sections";

beforeEach(() => {
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

it("carries the section to the replacement, and the buyer sees the new version under it", async () => {
  const res = await replace(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({
        fileName: "lesson-1-v2.mp4",
        mimeType: "video/mp4",
        sizeBytes: 4096,
      }),
    }),
    { params: Promise.resolve({ productId: "dp_1", assetId: "as_v1" }) },
  );
  expect(res.status).toBe(201);
  const created = mockCreate.mock.calls[0][0].data as {
    id: string;
    sectionId: string | null;
    order: number;
    version: number;
  };
  expect(created).toMatchObject({
    sectionId: "sec_week1",
    order: 2,
    version: 2,
  });

  // The commit retires v1 and verifies v2; the buyer's read sees both rows.
  const at = (day: number) => new Date(Date.UTC(2026, 10, day));
  const base = {
    lineageId: "lin_1",
    originalName: "lesson-1.mp4",
    mimeType: "video/mp4",
    sizeBytes: 4096,
    durationSeconds: 600,
    order: created.order,
    createdAt: at(1),
  };
  const rows: BuyerAssetRow[] = [
    {
      ...base,
      id: "as_v1",
      version: 1,
      status: "SUPERSEDED",
      sectionId: "sec_week1",
      verifiedAt: at(1),
      supersededAt: at(9),
    },
    {
      ...base,
      id: created.id,
      version: 2,
      status: "VERIFIED",
      sectionId: created.sectionId,
      verifiedAt: at(9),
      supersededAt: null,
    },
  ];
  const { files } = buyerFileView({
    purchasedAt: at(5),
    rows,
    lastDownloadByLineage: new Map(),
    nameOf: (r) => r.originalName,
    allowVideoDownload: false,
  });
  expect(
    groupFilesBySection(
      [
        { id: "sec_week1", title: "Week 1" },
        { id: "sec_week2", title: "Week 2" },
      ],
      files,
    ).map((g) => [g.title, g.files.map((f) => f.id)]),
  ).toEqual([["Week 1", [created.id]]]);
});
