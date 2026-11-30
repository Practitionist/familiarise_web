/**
 * @jest-environment node
 */

/**
 * The image upload lands in private staging; the commit takes only a key this
 * module minted in the caller's folder, bytes that match its type and a size
 * under the cap, copies it to the public bucket, swaps the column by
 * compare-and-swap, and deletes the staged and previous objects only after a won write.
 */

const SUPABASE = "https://proj.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const calls: string[] = [];
const mockDeleteAsset = jest.fn(async (bucket: string, path: string) => {
  calls.push(`delete:${bucket}/${path}`);
  return true;
});
const mockHead = jest.fn();
const mockCreateSignedUploadUrl = jest.fn(
  async (_bucket: string, _path: string, _opts: unknown) => ({
    data: { signedUrl: `${SUPABASE}/upload/sign`, token: "tok" },
    error: null,
  }),
);
// The public buckets' objects, as `bucket/path`; a copy onto one answers 409 like Storage.
const published = new Set<string>();
const mockCopy = jest.fn(
  async (
    bucket: string,
    from: string,
    to: string,
    opts: { destinationBucket: string },
  ): Promise<
    | { data: { path: string }; error: null }
    | { data: null; error: Record<string, unknown> }
  > => {
    const destination = `${opts.destinationBucket}/${to}`;
    calls.push(`copy:${bucket}/${from}->${destination}`);
    if (published.has(destination)) {
      return {
        data: null,
        error: {
          status: 409,
          statusCode: "409",
          code: "ResourceAlreadyExists",
          message: "The resource already exists",
        },
      };
    }
    published.add(destination);
    return { data: { path: destination }, error: null };
  },
);
const mockEnsureBucket = jest.fn(async (_bucket: string) => true);

jest.mock("@/lib/supabase-storage-core", () => ({
  deleteAsset: (bucket: string, path: string) => mockDeleteAsset(bucket, path),
  ensureBucketExists: (bucket: string) => mockEnsureBucket(bucket),
  generateStorageFileName: (mime: string) =>
    `11111111-2222-4333-8444-555555555555.${mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg"}`,
  supabaseAdmin: {
    storage: {
      from: (bucket: string) => ({
        createSignedUploadUrl: (path: string, opts: unknown) =>
          mockCreateSignedUploadUrl(bucket, path, opts),
        copy: (from: string, to: string, opts: { destinationBucket: string }) =>
          mockCopy(bucket, from, to, opts),
      }),
    },
  },
}));
jest.mock("@/lib/documents/storage-verify", () => ({
  readStoredObjectHead: (...args: unknown[]) => mockHead(...args),
}));
const mockReportMessage = jest.fn();
jest.mock("@/lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReportMessage(...a),
  reportSentryError: jest.fn(),
}));
const mockPurge = jest.fn();
jest.mock("@/lib/data/public-cache", () => ({
  purgeDigitalProductSurfaces: (...a: unknown[]) => mockPurge(...a),
}));

const column: { image: string | null } = { image: null };
const readUser = async () => ({
  image: column.image,
  profileDisplayImage: null,
});
const mockUserFindUnique = jest.fn(async (..._a: unknown[]) => readUser());
const mockUserUpdateMany = jest.fn(
  async (args: {
    where: { id: string; image: string | null };
    data: { image: string | null };
  }) => {
    calls.push("write");
    if (column.image !== args.where.image) return { count: 0 };
    column.image = args.data.image;
    return { count: 1 };
  },
);
// The owner's row as erasure leaves it; the share lock reads no row once it is erased.
const mockOwner = { erased: false };
const mockTx = {
  $queryRaw: jest.fn(async () => (mockOwner.erased ? [] : [{ id: "u1" }])),
  user: { updateMany: (args: never) => mockUserUpdateMany(args) },
  orgBrandingProfile: { updateMany: jest.fn(async () => ({ count: 1 })) },
  orgAuditLog: { create: jest.fn(async () => ({})) },
};
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
      updateMany: (args: never) => mockUserUpdateMany(args),
    },
    digitalProduct: {
      findUnique: jest.fn(async (args: { select: object }) =>
        "coverImagePath" in args.select
          ? { coverImagePath: null }
          : {
              consultantProfileId: "cp1",
              slug: "guide",
              status: "PUBLISHED",
              takenDownAt: null,
            },
      ),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    orgBrandingProfile: {
      findUnique: jest.fn(async () => null),
      upsert: jest.fn(async () => ({ organizationId: "org1" })),
    },
    $transaction: jest.fn(async (fn: (tx: typeof mockTx) => unknown) =>
      fn(mockTx),
    ),
  },
}));

import { BUCKET_POLICIES } from "@/lib/storage/bucket-policies";
import { IMAGE_TARGET_POLICY } from "@/lib/storage/image-upload-policy";
import {
  INTRO_VIDEO_CONTENT_TYPE,
  INTRO_VIDEO_MAX_BYTES,
} from "@/lib/profiles/intro-video-contract";
import {
  commitImageUpload,
  createImageUpload,
  publicImageUrl,
  removeImage,
  type ImageOwner,
} from "@/lib/storage/image-upload";

const avatar: ImageOwner = { target: "AVATAR", userId: "u1" };
const KEY = "11111111-2222-4333-8444-555555555555";
const path = (ext = "png") => `avatars/u1/${KEY}.${ext}`;
const staged = (p = path()) => `profile-images/${p}`;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
]);
// A Windows executable renamed to .png.
const EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

const stored = (head: Uint8Array, size = 1024) =>
  mockHead.mockResolvedValue({ ok: true, size, head });

beforeEach(() => {
  jest.clearAllMocks();
  calls.length = 0;
  published.clear();
  column.image = null;
  mockOwner.erased = false;
});

describe("the upload-staging bucket", () => {
  it("is private, holds the largest staged cap and accepts every staged target's types", () => {
    const policies = Object.values(IMAGE_TARGET_POLICY);
    const staging = BUCKET_POLICIES["upload-staging"];
    expect(staging.public).toBe(false);
    expect(staging.fileSizeLimit).toBe(
      Math.max(INTRO_VIDEO_MAX_BYTES, ...policies.map((p) => p.maxBytes)),
    );
    expect(staging.allowedMimeTypes).toEqual(
      expect.arrayContaining([INTRO_VIDEO_CONTENT_TYPE]),
    );
    for (const policy of policies) {
      expect(staging.allowedMimeTypes).toEqual(
        expect.arrayContaining([...policy.mimeTypes]),
      );
    }
  });

  it("refuses a 50 MB avatar at create and at commit, though staging would hold it", async () => {
    const fifty = 50 * 1024 * 1024;
    expect(fifty).toBeLessThanOrEqual(
      BUCKET_POLICIES["upload-staging"].fileSizeLimit,
    );
    expect(
      await createImageUpload(avatar, {
        mimeType: "image/png",
        sizeBytes: fifty,
      }),
    ).toEqual({ ok: false, code: "IMAGE_TOO_LARGE" });
    expect(mockCreateSignedUploadUrl).not.toHaveBeenCalled();

    // A PUT that bypassed the declared size lands in staging and stops at the commit.
    stored(PNG, fifty);
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "IMAGE_TOO_LARGE",
    });
    expect(calls).toEqual([`delete:upload-staging/${staged()}`]);
    expect(mockCopy).not.toHaveBeenCalled();
  });
});

describe("createImageUpload", () => {
  it("mints a fresh key under the caller's own folder with the extension from the type", async () => {
    const minted = await createImageUpload(avatar, {
      mimeType: "image/jpg",
      sizeBytes: 1000,
    });
    expect(minted).toEqual({
      ok: true,
      path: `avatars/u1/${KEY}.jpg`,
      signedUrl: `${SUPABASE}/upload/sign`,
      token: "tok",
      mimeType: "image/jpeg",
    });
  });

  it("signs the upload into upload-staging, keyed by the destination, never into a public bucket", async () => {
    await createImageUpload(avatar, { mimeType: "image/png", sizeBytes: 10 });
    expect(mockCreateSignedUploadUrl).toHaveBeenCalledTimes(1);
    expect(mockCreateSignedUploadUrl).toHaveBeenCalledWith(
      "upload-staging",
      staged(),
      { upsert: false },
    );
    expect(mockEnsureBucket).toHaveBeenCalledWith("upload-staging");
  });

  it.each([
    [
      "the display image",
      { target: "DISPLAY_IMAGE", userId: "u1" } as ImageOwner,
      `profile-images/display/u1/${KEY}.png`,
    ],
    [
      "the consultant cover",
      {
        target: "CONSULTANT_COVER",
        consultantProfileId: "cp1",
        userId: "u1",
      } as ImageOwner,
      `profile-media/covers/cp1/${KEY}.png`,
    ],
  ])(
    "signs %s into upload-staging under its public bucket's key",
    async (_label, owner, stagedKey) => {
      await createImageUpload(owner, { mimeType: "image/png", sizeBytes: 10 });
      expect(mockCreateSignedUploadUrl).toHaveBeenCalledTimes(1);
      expect(mockCreateSignedUploadUrl).toHaveBeenCalledWith(
        "upload-staging",
        stagedKey,
        { upsert: false },
      );
    },
  );

  it("refuses SVG, an unknown type and an oversize declaration before minting", async () => {
    for (const mimeType of ["image/svg+xml", "application/pdf"]) {
      expect(
        await createImageUpload(
          { target: "ORG_LOGO", orgId: "org1", memberId: "m1" },
          { mimeType, sizeBytes: 10 },
        ),
      ).toEqual({ ok: false, code: "IMAGE_TYPE_UNSUPPORTED" });
    }
    expect(
      await createImageUpload(
        { target: "ORG_LOGO", orgId: "org1", memberId: "m1" },
        { mimeType: "image/png", sizeBytes: 2 * 1024 * 1024 + 1 },
      ),
    ).toEqual({ ok: false, code: "IMAGE_TOO_LARGE" });
    expect(mockCreateSignedUploadUrl).not.toHaveBeenCalled();
  });
});

describe("commitImageUpload", () => {
  it.each([
    ["png", PNG],
    ["jpg", JPEG],
    ["webp", WEBP],
  ])("accepts a real %s image and writes its public URL", async (ext, head) => {
    stored(head);
    const result = await commitImageUpload(avatar, path(ext));
    const url = `${SUPABASE}/storage/v1/object/public/profile-images/${path(ext)}`;
    expect(result).toEqual({ ok: true, url });
    expect(column.image).toBe(url);
    expect(mockHead).toHaveBeenCalledWith("upload-staging", staged(path(ext)));
    expect(mockDeleteAsset).toHaveBeenCalledTimes(1);
    expect(mockDeleteAsset).toHaveBeenCalledWith(
      "upload-staging",
      staged(path(ext)),
    );
  });

  it("refuses an executable renamed .png and deletes it", async () => {
    stored(EXE);
    expect(await commitImageUpload(avatar, path("png"))).toEqual({
      ok: false,
      code: "IMAGE_CONTENT_MISMATCH",
    });
    expect(mockDeleteAsset).toHaveBeenCalledTimes(1);
    expect(mockDeleteAsset).toHaveBeenCalledWith("upload-staging", staged());
    expect(mockCopy).not.toHaveBeenCalled();
    expect(column.image).toBeNull();
  });

  it("refuses a JPEG stored under a .png key", async () => {
    stored(JPEG);
    expect(await commitImageUpload(avatar, path("png"))).toMatchObject({
      code: "IMAGE_CONTENT_MISMATCH",
    });
  });

  it("refuses an object over the target's cap and deletes it", async () => {
    stored(PNG, 2 * 1024 * 1024 + 1);
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "IMAGE_TOO_LARGE",
    });
    expect(mockDeleteAsset).toHaveBeenCalledTimes(1);
    expect(mockDeleteAsset).toHaveBeenCalledWith("upload-staging", staged());
    expect(mockCopy).not.toHaveBeenCalled();
  });

  it.each([
    ["another user's folder", `avatars/u2/${KEY}.png`],
    ["another target's folder", `display/u1/${KEY}.png`],
    ["a traversal", `avatars/u1/../u2/${KEY}.png`],
    ["a client-chosen name", "avatars/u1/me.png"],
    ["an SVG key", `avatars/u1/${KEY}.svg`],
  ])("refuses a path in %s without touching it", async (_label, outside) => {
    stored(PNG);
    expect(await commitImageUpload(avatar, outside)).toEqual({
      ok: false,
      code: "IMAGE_PATH_INVALID",
    });
    expect(mockHead).not.toHaveBeenCalled();
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("refuses a replay of the committed key and keeps its object", async () => {
    stored(PNG);
    await commitImageUpload(avatar, path());
    mockDeleteAsset.mockClear();
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "IMAGE_ALREADY_COMMITTED",
    });
    expect(mockDeleteAsset).not.toHaveBeenCalled();
    expect(mockCopy).toHaveBeenCalledTimes(1);
  });

  it("answers not uploaded for a missing object and keeps an unavailable one for a retry", async () => {
    mockHead.mockResolvedValueOnce({ ok: false, code: "STORAGE_MISSING" });
    expect(await commitImageUpload(avatar, path())).toMatchObject({
      code: "IMAGE_NOT_UPLOADED",
    });
    mockHead.mockResolvedValueOnce({ ok: false, code: "STORAGE_UNAVAILABLE" });
    expect(await commitImageUpload(avatar, path())).toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("loses the column swap to a concurrent commit and deletes nothing", async () => {
    stored(PNG);
    const winner = publicImageUrl(
      "profile-images",
      `avatars/u1/99999999-2222-4333-8444-555555555555.png`,
    );
    // Another tab commits between this commit's read and its write.
    mockUserUpdateMany.mockImplementationOnce(async () => {
      column.image = winner;
      return { count: 0 };
    });
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "IMAGE_CHANGED",
    });
    expect(column.image).toBe(winner);
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("a losing commit deletes nothing, so a retry of the same key that wins keeps its object", async () => {
    const otherPath = `avatars/u1/99999999-2222-4333-8444-555555555555.png`;
    column.image = publicImageUrl("profile-images", "avatars/u1/original.png");
    stored(PNG);
    // A's swap finds the column moved to Y.
    mockUserUpdateMany.mockImplementationOnce(async () => {
      calls.push("write");
      column.image = publicImageUrl("profile-images", otherPath);
      return { count: 0 };
    });
    let retry: unknown;
    mockUserFindUnique
      .mockImplementationOnce(readUser)
      // A re-reads Y; retry B for the same key then swaps Y to X before A finishes.
      .mockImplementationOnce(async () => {
        const seen = await readUser();
        retry = await commitImageUpload(avatar, path());
        return seen;
      });

    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "IMAGE_CHANGED",
    });
    const url = publicImageUrl("profile-images", path());
    expect(retry).toEqual({ ok: true, url });
    expect(column.image).toBe(url);
    expect(published.has(`profile-images/${path()}`)).toBe(true);
    expect(calls).not.toContain(`delete:profile-images/${path()}`);
    // The only delete of X's staged copy is B's, after its winning write.
    expect(
      calls.filter((c) => c === `delete:upload-staging/${staged()}`),
    ).toHaveLength(1);
    expect(calls.at(-2)).toBe(`delete:upload-staging/${staged()}`);
  });

  it("attaches nothing for an owner erased while the commit was in flight, and removes the published and staged objects", async () => {
    stored(PNG);
    // The scrub committed after this commit read the column: still null, owner now erased.
    mockOwner.erased = true;

    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(column.image).toBeNull();
    expect(mockUserUpdateMany).not.toHaveBeenCalled();
    expect(calls).toEqual([
      `copy:upload-staging/${staged()}->profile-images/${path()}`,
      `delete:profile-images/${path()}`,
      `delete:upload-staging/${staged()}`,
    ]);
  });

  it("swaps a live owner's column under the owner's share lock, with the not-erased predicate in the swap", async () => {
    stored(PNG);
    expect(await commitImageUpload(avatar, path())).toMatchObject({ ok: true });
    expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(mockUserUpdateMany).toHaveBeenCalledWith({
      where: { id: "u1", image: null, erasedAt: null },
      data: { image: publicImageUrl("profile-images", path()) },
    });
  });

  it("copies to the destination, swaps the column, then deletes the staged object and the previous image", async () => {
    const previousPath = "avatars/u1/old-object.png";
    column.image = publicImageUrl("profile-images", previousPath);
    stored(PNG);
    expect(await commitImageUpload(avatar, path())).toMatchObject({ ok: true });
    expect(calls).toEqual([
      `copy:upload-staging/${staged()}->profile-images/${path()}`,
      "write",
      `delete:upload-staging/${staged()}`,
      `delete:profile-images/${previousPath}`,
    ]);
  });

  it("answers storage unavailable on a failed copy, keeps the staged object, and a retry succeeds", async () => {
    stored(PNG);
    mockCopy.mockResolvedValueOnce({
      data: null,
      error: { status: 500, statusCode: "500", message: "Internal" },
    });
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(mockDeleteAsset).not.toHaveBeenCalled();
    expect(column.image).toBeNull();

    const url = publicImageUrl("profile-images", path());
    expect(await commitImageUpload(avatar, path())).toEqual({ ok: true, url });
    expect(column.image).toBe(url);
  });

  it("counts a destination already copied by an earlier attempt as copied", async () => {
    stored(PNG);
    published.add(`profile-images/${path()}`);
    const url = publicImageUrl("profile-images", path());
    expect(await commitImageUpload(avatar, path())).toEqual({ ok: true, url });
  });

  it("never deletes a previous value outside the folder, such as an external avatar", async () => {
    column.image = "https://lh3.googleusercontent.com/a/photo";
    stored(PNG);
    expect(await commitImageUpload(avatar, path())).toMatchObject({ ok: true });
    expect(mockDeleteAsset).toHaveBeenCalledTimes(1);
    expect(mockDeleteAsset).toHaveBeenCalledWith("upload-staging", staged());
  });

  it("reports a failed previous-object delete once and keeps the new image", async () => {
    column.image = publicImageUrl("profile-images", "avatars/u1/old.png");
    stored(PNG);
    // The staged object goes first; the previous image's delete fails.
    mockDeleteAsset.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const result = await commitImageUpload(avatar, path());
    expect(result).toMatchObject({ ok: true });
    expect(mockReportMessage).toHaveBeenCalledTimes(1);
  });

  it("purges a published product's pages after its cover changes", async () => {
    stored(PNG);
    const result = await commitImageUpload(
      { target: "PLAN_COVER", planType: "digital-products", planId: "dp1" },
      `digital-products/dp1/${KEY}.png`,
    );
    expect(result).toMatchObject({ ok: true });
    expect(mockPurge).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "guide" }),
    );
  });

  it("writes an org logo with its audit row in one transaction", async () => {
    stored(PNG);
    const result = await commitImageUpload(
      { target: "ORG_LOGO", orgId: "org1", memberId: "m1" },
      `logos/org1/${KEY}.png`,
    );
    expect(result).toMatchObject({ ok: true });
    expect(mockTx.orgBrandingProfile.updateMany).toHaveBeenCalledWith({
      where: { organizationId: "org1", logo: null },
      data: { logo: expect.stringContaining(`logos/org1/${KEY}.png`) },
    });
    expect(mockTx.orgAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorMembershipId: "m1",
        description: "Organization logo updated",
      }),
    });
  });
});

describe("removeImage", () => {
  it("deletes the object the column names, then clears the column", async () => {
    column.image = publicImageUrl("profile-images", path());
    expect(await removeImage(avatar)).toEqual({ ok: true, removed: true });
    expect(calls).toEqual([`delete:profile-images/${path()}`, "write"]);
    expect(column.image).toBeNull();
  });

  it("keeps the column when the object delete fails, so it can be retried", async () => {
    column.image = publicImageUrl("profile-images", path());
    mockDeleteAsset.mockResolvedValueOnce(false);
    expect(await removeImage(avatar)).toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(column.image).not.toBeNull();
  });
});
