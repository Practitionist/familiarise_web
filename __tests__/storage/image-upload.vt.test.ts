/**
 * @vitest-environment node
 */

/**
 * The image upload lands in private staging; the commit takes only a key this
 * module minted in the caller's folder, bytes that match its type and a size
 * under the cap, copies it to a public key no earlier commit used, swaps the
 * column by compare-and-swap, and deletes the staged and previous objects only
 * after a won write.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const SUPABASE = vi.hoisted(() => "https://proj.supabase.co");
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const calls: string[] = vi.hoisted(() => []);
// The public buckets' objects, as `bucket/path`; a copy onto one answers 409 like Storage.
const published = vi.hoisted(() => new Set<string>());
/** Staged objects a commit has deleted; a copy from one answers 404 as storage does. */
const goneStaged = vi.hoisted(() => new Set<string>());
// A delete of `held.key` waits until the test releases it.
const held: { key: string | null; reached: () => void; release: () => void } =
  vi.hoisted(() => ({
    key: null,
    reached: () => {},
    release: () => {},
  }));
const mockDeleteAsset = await vi.hoisted(async () =>
  vi.fn(async (bucket: string, path: string) => {
    calls.push(`delete:${bucket}/${path}`);
    if (held.key === `${bucket}/${path}`) {
      held.key = null;
      await new Promise<void>((resolve) => {
        held.release = resolve;
        held.reached();
      });
    }
    published.delete(`${bucket}/${path}`);
    if (bucket === "upload-staging") goneStaged.add(path);
    return true;
  }),
);
const mockHead = vi.hoisted(() => vi.fn());
const mockCreateSignedUploadUrl = vi.hoisted(() =>
  vi.fn(async function (_bucket: string, _path: string, _opts: unknown) {
    return {
      data: { signedUrl: `${SUPABASE}/upload/sign`, token: "tok" },
      error: null,
    };
  }),
);
const mockCopy = vi.hoisted(() =>
  vi.fn(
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
      if (bucket === "upload-staging" && goneStaged.has(from)) {
        return {
          data: null,
          error: {
            status: 404,
            statusCode: "404",
            message: "Object not found",
          },
        };
      }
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
  ),
);
const mockEnsureBucket = vi.hoisted(() =>
  vi.fn(async (_bucket: string) => true),
);

vi.mock("@/lib/supabase-storage-core", () => ({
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
vi.mock("@/lib/documents/storage-verify", () => ({
  readStoredObjectHead: (...args: unknown[]) => mockHead(...args),
}));
const mockReportMessage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReportMessage(...a),
  reportSentryError: vi.fn(),
}));
const mockPurge = vi.hoisted(() => vi.fn());
vi.mock("@/lib/data/public-cache", () => ({
  purgeDigitalProductSurfaces: (...a: unknown[]) => mockPurge(...a),
}));

const column: { image: string | null } = vi.hoisted(() => ({ image: null }));
const readUser = vi.hoisted(() => async () => ({
  image: column.image,
  profileDisplayImage: null,
  erasedAt: mockOwner.erasedAtStart ? new Date(0) : null,
}));
const mockUserFindUnique = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => readUser()),
);
const mockUserUpdateMany = vi.hoisted(() =>
  vi.fn(
    async (args: {
      where: { id: string; image: string | null };
      data: { image: string | null };
    }) => {
      calls.push("write");
      if (column.image !== args.where.image) return { count: 0 };
      column.image = args.data.image;
      return { count: 1 };
    },
  ),
);
// The owner's row as erasure leaves it; the share lock reads no row once it is erased.
// `erasedAtStart`: erased before the commit began; `erased`: erased while it was in flight.
const mockOwner = vi.hoisted(() => ({ erased: false, erasedAtStart: false }));
const mockTx = vi.hoisted(() => ({
  $queryRaw: vi.fn(async (_query: { sql: string }) =>
    mockOwner.erased ? [] : [{ id: "u1" }],
  ),
  user: { updateMany: (args: never) => mockUserUpdateMany(args) },
  digitalProduct: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  orgBrandingProfile: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  orgAuditLog: {
    create: vi.fn(async function () {
      return {};
    }),
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
      updateMany: (args: never) => mockUserUpdateMany(args),
    },
    digitalProduct: {
      findUnique: vi.fn(async (args: { select: object }) =>
        "coverImagePath" in args.select
          ? { coverImagePath: null }
          : {
              expertProfileId: "cp1",
              slug: "guide",
              status: "PUBLISHED",
              takenDownAt: null,
            },
      ),
    },
    orgBrandingProfile: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async function () {
        return { organizationId: "org1" };
      }),
    },
    $transaction: vi.fn(async (fn: (tx: typeof mockTx) => unknown) =>
      fn(mockTx),
    ),
  },
}));

import { BUCKET_POLICIES } from "@/lib/storage/bucket-policies";
import {
  ALLOWED_FILE_MIME_TYPES,
  MAX_FILE_BYTES,
} from "@/lib/documents/file-policy";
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
const productCover: ImageOwner = {
  target: "PLAN_COVER",
  planType: "digital-products",
  planId: "dp1",
  userId: "u1",
};
const KEY = vi.hoisted(() => "11111111-2222-4333-8444-555555555555");
const path = vi.hoisted(
  () =>
    (ext = "png") =>
      `avatars/u1/${KEY}.${ext}`,
);
const staged = (p = path()) => `profile-images/${p}`;
const KEY2 = "99999999-2222-4333-8444-555555555555";
const pathY = `avatars/u1/${KEY2}.png`;
const PUBLIC = `${SUPABASE}/storage/v1/object/public/profile-images/`;
const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** The public key of the grant `stem`: its uuid stem plus a per-commit uuid. */
const publishedShape = (stem = KEY, ext = "png", folder = "avatars/u1") =>
  new RegExp(`(?:^|/)${folder}/${stem}\\.${UUID_RE}\\.${ext}$`);
/** The public key each publish so far wrote, in order; claims stay in staging. */
const copiedKeys = () =>
  mockCopy.mock.calls
    .filter((c) => c[3].destinationBucket !== "upload-staging")
    .map((c) => c[2]);
/** The claim each commit so far checked, as its staging key. */
const claimKeys = () =>
  mockCopy.mock.calls
    .filter((c) => c[3].destinationBucket === "upload-staging")
    .map((c) => c[2]);
/** Deletes other than of a commit's own claim. */
const deletes = () =>
  mockDeleteAsset.mock.calls.filter(([, p]) => !p.includes(".claim-"));
/** A claim key of grant `p`: its uuid stem plus `claim-` and a per-attempt uuid. */
const claimShape = (p = path()) =>
  new RegExp(
    `^${staged(p).slice(0, staged(p).lastIndexOf("."))}\\.claim-${UUID_RE}\\.${p.slice(p.lastIndexOf(".") + 1)}$`,
  );
/** The object path the avatar column names. */
const columnPath = () => column.image?.slice(PUBLIC.length) ?? null;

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
  vi.clearAllMocks();
  calls.length = 0;
  published.clear();
  goneStaged.clear();
  held.key = null;
  column.image = null;
  mockOwner.erased = false;
  mockOwner.erasedAtStart = false;
});

describe("the upload-staging bucket", () => {
  it("is private, holds the largest staged target's cap and accepts every target's types", () => {
    const policies = Object.values(IMAGE_TARGET_POLICY);
    const staging = BUCKET_POLICIES["upload-staging"];
    expect(staging.public).toBe(false);
    expect(staging.fileSizeLimit).toBe(
      Math.max(
        INTRO_VIDEO_MAX_BYTES,
        MAX_FILE_BYTES,
        ...policies.map((p) => p.maxBytes),
      ),
    );
    for (const types of [
      ...policies.map((p) => p.mimeTypes),
      ALLOWED_FILE_MIME_TYPES,
      [INTRO_VIDEO_CONTENT_TYPE],
    ]) {
      expect(staging.allowedMimeTypes).toEqual(
        expect.arrayContaining([...types]),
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
    const [claim] = claimKeys();
    expect(calls).toEqual([
      `copy:upload-staging/${staged()}->upload-staging/${claim}`,
      `delete:upload-staging/${staged()}`,
      `delete:upload-staging/${claim}`,
    ]);
    expect(copiedKeys()).toEqual([]);
  });

  it("refuses an image over its target's cap though under the bucket's, at grant and at commit", async () => {
    const cover: ImageOwner = {
      ...productCover,
      planId: "p1",
    };
    const size = IMAGE_TARGET_POLICY.PLAN_COVER.maxBytes + 1024 * 1024;
    expect(size).toBeLessThan(BUCKET_POLICIES["upload-staging"].fileSizeLimit);
    expect(
      await createImageUpload(cover, {
        mimeType: "image/png",
        sizeBytes: size,
      }),
    ).toEqual({ ok: false, code: "IMAGE_TOO_LARGE" });
    expect(mockCreateSignedUploadUrl).not.toHaveBeenCalled();
    stored(PNG, size);
    const grant = `digital-products/p1/${KEY}.png`;
    expect(await commitImageUpload(cover, grant)).toEqual({
      ok: false,
      code: "IMAGE_TOO_LARGE",
    });
    expect(mockDeleteAsset).toHaveBeenCalledWith(
      "upload-staging",
      `plan-images/${grant}`,
    );
    expect(copiedKeys()).toEqual([]);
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
        expertProfileId: "cp1",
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
    expect(columnPath()).toMatch(publishedShape(KEY, ext));
    expect(result).toEqual({ ok: true, url: column.image });
    expect(published.has(`profile-images/${columnPath()}`)).toBe(true);
    const [claim] = claimKeys();
    expect(claim).toMatch(claimShape(path(ext)));
    expect(mockHead).toHaveBeenCalledWith("upload-staging", claim);
    expect(mockDeleteAsset).toHaveBeenCalledWith("upload-staging", claim);
    expect(deletes()).toHaveLength(1);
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
    expect(deletes()).toHaveLength(1);
    expect(mockDeleteAsset).toHaveBeenCalledWith("upload-staging", staged());
    expect(copiedKeys()).toEqual([]);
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
    expect(deletes()).toHaveLength(1);
    expect(mockDeleteAsset).toHaveBeenCalledWith("upload-staging", staged());
    expect(copiedKeys()).toEqual([]);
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
    expect(copiedKeys()).toHaveLength(1);
  });

  it("refuses a replay of the grant the column holds before any storage call", async () => {
    column.image = publicImageUrl(
      "profile-images",
      `avatars/u1/${KEY}.${KEY2}.png`,
    );
    stored(PNG);
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "IMAGE_ALREADY_COMMITTED",
    });
    expect(mockHead).not.toHaveBeenCalled();
    expect(mockCopy).not.toHaveBeenCalled();
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("publishes two commits of one grant under different public keys", async () => {
    stored(PNG);
    // X's staged object survives its first commit, so the replay can copy it.
    mockDeleteAsset.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await commitImageUpload(avatar, path());
    await commitImageUpload(avatar, pathY);
    expect(await commitImageUpload(avatar, path())).toMatchObject({
      ok: true,
    });
    const [first, , again] = copiedKeys();
    expect(first).toMatch(publishedShape());
    expect(again).toMatch(publishedShape());
    expect(again).not.toBe(first);
    expect(columnPath()).toBe(again);
  });

  it("keeps the current image when a replayed grant wins while an older cleanup of it is pending", async () => {
    stored(PNG);
    // X commits, but its staged copy survives the discard after its claim's.
    mockDeleteAsset.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await commitImageUpload(avatar, path());
    const x1 = columnPath();
    // Y replaces X; Y's delete of X's public object is held in flight.
    const reached = new Promise<void>((resolve) => {
      held.reached = resolve;
    });
    held.key = `profile-images/${x1}`;
    const y = commitImageUpload(avatar, pathY);
    await reached;
    // A replayed commit of X wins Y → X before Y's delete reaches storage.
    expect(await commitImageUpload(avatar, path())).toMatchObject({
      ok: true,
    });
    held.release();
    expect(await y).toMatchObject({ ok: true });
    expect(published.has(`profile-images/${columnPath()}`)).toBe(true);
    expect(columnPath()).toMatch(publishedShape());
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
    expect(deletes()).toEqual([]);
  });

  it("loses the column swap to a concurrent commit and deletes only its own public copy", async () => {
    const previousPath = "avatars/u1/old-object.png";
    column.image = publicImageUrl("profile-images", previousPath);
    published.add(`profile-images/${previousPath}`);
    stored(PNG);
    const winner = publicImageUrl("profile-images", pathY);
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
    const [own] = copiedKeys();
    expect(own).toMatch(publishedShape());
    expect(deletes()).toEqual([["profile-images", own]]);
    expect(published.has(`profile-images/${own}`)).toBe(false);
    expect(published.has(`profile-images/${previousPath}`)).toBe(true);
  });

  it("a losing commit keeps the staged object and a concurrent retry of the same grant that wins keeps its own copy", async () => {
    column.image = publicImageUrl("profile-images", "avatars/u1/original.png");
    stored(PNG);
    // A's swap finds the column moved to Y.
    mockUserUpdateMany.mockImplementationOnce(async () => {
      calls.push("write");
      column.image = publicImageUrl("profile-images", pathY);
      return { count: 0 };
    });
    let retry: unknown;
    mockUserFindUnique
      // A's erased-owner check, then A's read of the column.
      .mockImplementationOnce(readUser)
      .mockImplementationOnce(readUser)
      // A re-reads Y; retry B of the same grant then swaps Y to X before A finishes.
      .mockImplementationOnce(async () => {
        const seen = await readUser();
        retry = await commitImageUpload(avatar, path());
        return seen;
      });

    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "IMAGE_CHANGED",
    });
    const [ownA, ownB] = copiedKeys();
    expect(ownB).not.toBe(ownA);
    expect(retry).toEqual({ ok: true, url: column.image });
    expect(columnPath()).toBe(ownB);
    expect(published.has(`profile-images/${ownB}`)).toBe(true);
    expect(calls).toContain(`delete:profile-images/${ownA}`);
    expect(calls).not.toContain(`delete:profile-images/${ownB}`);
    // The only delete of X's staged copy is B's, after its winning write.
    expect(
      calls.filter((c) => c === `delete:upload-staging/${staged()}`),
    ).toHaveLength(1);
  });

  it("refuses an owner already erased before the replay lookup and any copy, and deletes only the staged object", async () => {
    stored(PNG);
    await commitImageUpload(avatar, path());
    calls.length = 0;
    vi.clearAllMocks();
    // A replay of the committed grant after erasure gets no success answer.
    mockOwner.erasedAtStart = true;
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(mockHead).not.toHaveBeenCalled();
    expect(mockCopy).not.toHaveBeenCalled();
    expect(calls).toEqual([`delete:upload-staging/${staged()}`]);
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
    const [key] = copiedKeys();
    const [claim] = claimKeys();
    expect(key).toMatch(publishedShape());
    expect(calls).toEqual([
      `copy:upload-staging/${staged()}->upload-staging/${claim}`,
      `copy:upload-staging/${claim}->profile-images/${key}`,
      `delete:upload-staging/${claim}`,
      `delete:profile-images/${key}`,
      `delete:upload-staging/${staged()}`,
    ]);
  });

  it("swaps a live owner's column under the owner's write lock, with the not-erased predicate in the swap", async () => {
    stored(PNG);
    expect(await commitImageUpload(avatar, path())).toMatchObject({ ok: true });
    expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);
    // Two swaps of one user's row each holding a share lock would deadlock on their updates.
    expect(mockTx.$queryRaw.mock.calls[0][0].sql).toMatch(
      /"erasedAt" IS NULL FOR NO KEY UPDATE$/,
    );
    const [key] = copiedKeys();
    expect(mockUserUpdateMany).toHaveBeenCalledWith({
      where: { id: "u1", image: null, erasedAt: null },
      data: { image: publicImageUrl("profile-images", key) },
    });
  });

  it("copies to a fresh public key, swaps the column, then deletes the staged object and the previous image", async () => {
    const previousPath = "avatars/u1/old-object.png";
    column.image = publicImageUrl("profile-images", previousPath);
    stored(PNG);
    expect(await commitImageUpload(avatar, path())).toMatchObject({ ok: true });
    const [own] = copiedKeys();
    const [claim] = claimKeys();
    expect(own).toMatch(publishedShape());
    expect(calls).toEqual([
      `copy:upload-staging/${staged()}->upload-staging/${claim}`,
      `copy:upload-staging/${claim}->profile-images/${own}`,
      `delete:upload-staging/${claim}`,
      "write",
      `delete:upload-staging/${staged()}`,
      `delete:profile-images/${previousPath}`,
    ]);
  });

  it("answers storage unavailable on a failed copy, keeps the staged object, and a retry succeeds", async () => {
    stored(PNG);
    mockCopy
      .mockImplementationOnce(mockCopy.getMockImplementation()!)
      .mockResolvedValueOnce({
        data: null,
        error: { status: 500, statusCode: "500", message: "Internal" },
      });
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(deletes()).toEqual([]);
    expect(column.image).toBeNull();

    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: true,
      url: column.image,
    });
    expect(columnPath()).toMatch(publishedShape());
  });

  it("answers storage unavailable on a copy that finds its destination taken, and keeps the staged object", async () => {
    stored(PNG);
    mockCopy.mockImplementationOnce(mockCopy.getMockImplementation()!);
    mockCopy.mockResolvedValueOnce({
      data: null,
      error: {
        status: 409,
        statusCode: "409",
        code: "ResourceAlreadyExists",
        message: "The resource already exists",
      },
    });
    expect(await commitImageUpload(avatar, path())).toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(deletes()).toEqual([]);
    expect(mockUserUpdateMany).not.toHaveBeenCalled();
    expect(column.image).toBeNull();
  });

  it("never deletes a previous value outside the folder, such as an external avatar", async () => {
    column.image = "https://lh3.googleusercontent.com/a/photo";
    stored(PNG);
    expect(await commitImageUpload(avatar, path())).toMatchObject({ ok: true });
    expect(deletes()).toEqual([["upload-staging", staged()]]);
  });

  it("reports a failed previous-object delete once and keeps the new image", async () => {
    column.image = publicImageUrl("profile-images", "avatars/u1/old.png");
    stored(PNG);
    // The claim and the staged object go first; the previous image's delete fails.
    mockDeleteAsset
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const result = await commitImageUpload(avatar, path());
    expect(result).toMatchObject({ ok: true });
    expect(mockReportMessage).toHaveBeenCalledTimes(1);
  });

  it("purges a published product's pages after its cover changes", async () => {
    stored(PNG);
    const result = await commitImageUpload(
      productCover,
      `digital-products/dp1/${KEY}.png`,
    );
    expect(result).toMatchObject({ ok: true });
    expect(mockPurge).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "guide" }),
    );
  });

  it.each([
    ["before the commit began", "erasedAtStart"],
    ["while the commit was in flight", "erased"],
  ] as const)(
    "saves no cover for an expert erased %s, and leaves no public copy",
    async (_when, state) => {
      stored(PNG);
      mockOwner[state] = true;
      expect(
        await commitImageUpload(
          productCover,
          `digital-products/dp1/${KEY}.png`,
        ),
      ).toEqual({ ok: false, code: "FORBIDDEN" });
      expect(mockTx.digitalProduct.updateMany).not.toHaveBeenCalled();
      expect(
        [...published].filter((o) => o.startsWith("plan-images/")),
      ).toEqual([]);
    },
  );

  it("writes an org logo with its audit row in one transaction", async () => {
    stored(PNG);
    const result = await commitImageUpload(
      { target: "ORG_LOGO", orgId: "org1", memberId: "m1" },
      `logos/org1/${KEY}.png`,
    );
    expect(result).toMatchObject({ ok: true });
    expect(mockTx.orgBrandingProfile.updateMany).toHaveBeenCalledWith({
      where: { organizationId: "org1", logo: null },
      data: {
        logo: expect.stringMatching(publishedShape(KEY, "png", "logos/org1")),
      },
    });
    expect(mockTx.orgAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorOrgMembershipId: "m1",
        description: "Organization logo updated",
      }),
    });
  });
});

describe("removeImage", () => {
  const current = `avatars/u1/${KEY}.${KEY2}.png`;

  it("clears the column by compare-and-swap, then deletes the object it named", async () => {
    column.image = publicImageUrl("profile-images", current);
    expect(await removeImage(avatar)).toEqual({ ok: true, removed: true });
    expect(calls).toEqual(["write", `delete:profile-images/${current}`]);
    expect(column.image).toBeNull();
  });

  it("deletes nothing when the column write fails", async () => {
    column.image = publicImageUrl("profile-images", current);
    mockUserUpdateMany.mockRejectedValueOnce(new Error("connection reset"));
    await expect(removeImage(avatar)).rejects.toThrow("connection reset");
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("deletes nothing and answers image changed when the column moved since it was read", async () => {
    column.image = publicImageUrl("profile-images", current);
    mockUserUpdateMany.mockImplementationOnce(async () => {
      column.image = publicImageUrl("profile-images", pathY);
      return { count: 0 };
    });
    expect(await removeImage(avatar)).toEqual({
      ok: false,
      code: "IMAGE_CHANGED",
    });
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("leaves the column null and reports once when the object delete fails", async () => {
    column.image = publicImageUrl("profile-images", current);
    mockDeleteAsset.mockResolvedValueOnce(false);
    expect(await removeImage(avatar)).toEqual({ ok: true, removed: true });
    expect(column.image).toBeNull();
    expect(mockReportMessage).toHaveBeenCalledTimes(1);
  });
});
