/**
 * @vitest-environment node
 */

/**
 * The consultant cover and display image targets: the cover's authoriser
 * admits only the profile's own user, the display image can only ever be the
 * caller's own, both upload to private staging, the commit checks a private
 * claim copy of the staged bytes and copies the claim to a fresh key in the public bucket, the cover swap
 * carries the owner predicate, and a replace deletes the staged and previous
 * objects after the write.
 * Every storage client is mocked; no request leaves the process.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const SUPABASE = vi.hoisted(() => "https://proj.supabase.co");
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const calls: string[] = vi.hoisted(() => []);
const copied: string[] = vi.hoisted(() => []);
// The claims commits made, as `upload-staging/<claim key>`.
const claimed: string[] = vi.hoisted(() => []);
const mockDeleteAsset = vi.hoisted(() =>
  vi.fn(async (bucket: string, path: string) => {
    calls.push(`delete:${bucket}/${path}`);
    return true;
  }),
);
const mockHead = vi.hoisted(() => vi.fn());
const mockCreateSignedUploadUrl = vi.hoisted(() =>
  vi.fn(async function (_bucket: string, _path: string) {
    return {
      data: { signedUrl: `${SUPABASE}/upload/sign`, token: "tok" },
      error: null,
    };
  }),
);
vi.mock("@/lib/supabase-storage-core", () => ({
  deleteAsset: (bucket: string, path: string) => mockDeleteAsset(bucket, path),
  ensureBucketExists: vi.fn(async () => true),
  generateStorageFileName: () => "11111111-2222-4333-8444-555555555555.jpg",
  supabaseAdmin: {
    storage: {
      from: (bucket: string) => ({
        createSignedUploadUrl: (path: string) =>
          mockCreateSignedUploadUrl(bucket, path),
        copy: async (
          from: string,
          to: string,
          opts: { destinationBucket: string },
        ) => {
          calls.push(`copy:${bucket}/${from}->${opts.destinationBucket}/${to}`);
          if (opts.destinationBucket === "upload-staging") {
            claimed.push(`upload-staging/${to}`);
          } else {
            copied.push(to);
          }
          return { data: { path: to }, error: null };
        },
      }),
    },
  },
}));
vi.mock("@/lib/documents/storage-verify", () => ({
  readStoredObjectHead: (...args: unknown[]) => mockHead(...args),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryMessage: vi.fn(),
  reportSentryError: vi.fn(),
}));
const mockPurgeExpert = vi.hoisted(() => vi.fn());
vi.mock("@/lib/data/public-cache", () => ({
  purgeExpertSurfaces: (...a: unknown[]) => mockPurgeExpert(...a),
  purgeDigitalProductSurfaces: vi.fn(),
}));
vi.mock("@/lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({ requireOrgAccess: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ applyRateLimit: vi.fn() }));

const profile = {
  id: "cp1",
  userId: "u1",
  coverImagePath: null as string | null,
};
const user = { id: "u1", profileDisplayImage: null as string | null };
const mockProfileFindFirst = vi.fn(
  async (args: { where: { id: string; userId: string } }) =>
    args.where.id === profile.id && args.where.userId === profile.userId
      ? { id: profile.id }
      : null,
);
const mockProfileUpdateMany = vi.fn(
  async (args: {
    where: { id: string; userId: string; coverImagePath: string | null };
    data: { coverImagePath: string | null };
  }) => {
    calls.push("write");
    const w = args.where;
    if (
      w.id !== profile.id ||
      w.userId !== profile.userId ||
      w.coverImagePath !== profile.coverImagePath
    ) {
      return { count: 0 };
    }
    profile.coverImagePath = args.data.coverImagePath;
    return { count: 1 };
  },
);
// The owner's row as erasure leaves it; the share lock reads no row once it is erased.
const mockOwner = vi.hoisted(() => ({ erased: false }));
vi.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    $queryRaw: vi.fn(async () => (mockOwner.erased ? [] : [{ id: "u1" }])),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: Object.assign(db, mockModels()) };
});
function mockModels() {
  return {
    expertProfile: {
      findFirst: (args: never) => mockProfileFindFirst(args),
      findUnique: vi.fn(async function () {
        return {
          coverImagePath: profile.coverImagePath,
        };
      }),
      updateMany: (args: never) => mockProfileUpdateMany(args),
    },
    user: {
      findUnique: vi.fn(async function () {
        return {
          image: null,
          profileDisplayImage: user.profileDisplayImage,
        };
      }),
      updateMany: vi.fn(
        async (args: {
          where: { id: string; profileDisplayImage: string | null };
          data: { profileDisplayImage: string | null };
        }) => {
          calls.push("write");
          if (
            args.where.id !== user.id ||
            args.where.profileDisplayImage !== user.profileDisplayImage
          ) {
            return { count: 0 };
          }
          user.profileDisplayImage = args.data.profileDisplayImage;
          return { count: 1 };
        },
      ),
    },
  };
}

import { authorizeImageSubject } from "@/lib/storage/image-upload-access";
import {
  commitImageUpload,
  createImageUpload,
  publicImageUrl,
  removeImage,
  type ImageOwner,
} from "@/lib/storage/image-upload";
import {
  ImageCommitRequestSchema,
  ImageUploadUrlRequestSchema,
} from "@/lib/storage/image-upload-policy";

const KEY = "11111111-2222-4333-8444-555555555555";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const cover: ImageOwner = {
  target: "CONSULTANT_COVER",
  expertProfileId: "cp1",
  userId: "u1",
};
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
const stored = (head: Uint8Array, size = 1024) =>
  mockHead.mockResolvedValue({ ok: true, size, head });
const coverKey = `covers/cp1/${KEY}.jpg`;
const stagedCover = `upload-staging/profile-media/${coverKey}`;
const FRESH = /^[0-9a-f-]{36}\.[0-9a-f-]{36}\.jpg$/;
/** The key the last commit published at; a fresh `<grantUuid>.<commitUuid>.<ext>` name. */
const lastCopy = () => copied[copied.length - 1];
/** The claim the last commit checked, as `upload-staging/<claim key>`. */
const lastClaim = () => claimed[claimed.length - 1];
const CLAIM = (folder: string, bucket: string) =>
  new RegExp(
    `^upload-staging/${bucket}/${folder}/${KEY}\\.claim-[0-9a-f-]{36}\\.jpg$`,
  );
const displayKey = `display/u1/${KEY}.jpg`;
const stagedDisplay = `upload-staging/profile-images/${displayKey}`;

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  copied.length = 0;
  claimed.length = 0;
  profile.coverImagePath = null;
  user.profileDisplayImage = null;
  mockOwner.erased = false;
});

describe("authorizeImageSubject", () => {
  it("admits the profile's own user for its cover", async () => {
    await expect(
      authorizeImageSubject(
        { target: "CONSULTANT_COVER", expertProfileId: "cp1" },
        "u1",
      ),
    ).resolves.toEqual({ ok: true, owner: cover });
    expect(mockProfileFindFirst).toHaveBeenCalledWith({
      where: { id: "cp1", userId: "u1", deletedAt: null },
      select: { id: true },
    });
  });

  it("refuses another user's profile with 403", async () => {
    const result = await authorizeImageSubject(
      { target: "CONSULTANT_COVER", expertProfileId: "cp1" },
      "u2",
    );
    expect(result).toMatchObject({
      ok: false,
      response: expect.objectContaining({ status: 403 }),
    });
  });

  it("a display image names no user, so it is always the caller's own", async () => {
    const parsed = ImageUploadUrlRequestSchema.parse({
      target: "DISPLAY_IMAGE",
      userId: "someone-else",
      mimeType: "image/png",
      sizeBytes: 10,
    });
    expect(parsed).not.toHaveProperty("userId");
    await expect(authorizeImageSubject(parsed, "u1")).resolves.toEqual({
      ok: true,
      owner: { target: "DISPLAY_IMAGE", userId: "u1" },
    });
  });

  it("the cover body needs the profile id in both route schemas", () => {
    const base = { target: "CONSULTANT_COVER" };
    expect(
      ImageUploadUrlRequestSchema.safeParse({
        ...base,
        mimeType: "image/png",
        sizeBytes: 10,
      }).success,
    ).toBe(false);
    expect(
      ImageCommitRequestSchema.safeParse({
        ...base,
        expertProfileId: "cp1",
        path: "covers/cp1/x.png",
      }).success,
    ).toBe(true);
  });
});

describe("CONSULTANT_COVER upload and commit", () => {
  it("mints keys under covers/<profileId>/ in profile-media and caps them at 5 MB", async () => {
    await expect(
      createImageUpload(cover, { mimeType: "image/jpeg", sizeBytes: 1000 }),
    ).resolves.toMatchObject({ ok: true, path: coverKey });
    expect(mockCreateSignedUploadUrl).toHaveBeenCalledWith(
      "upload-staging",
      `profile-media/${coverKey}`,
    );
    await expect(
      createImageUpload(cover, {
        mimeType: "image/jpeg",
        sizeBytes: 5 * 1024 * 1024 + 1,
      }),
    ).resolves.toEqual({ ok: false, code: "IMAGE_TOO_LARGE" });
    await expect(
      createImageUpload(cover, { mimeType: "video/mp4", sizeBytes: 1000 }),
    ).resolves.toEqual({ ok: false, code: "IMAGE_TYPE_UNSUPPORTED" });
  });

  it("deletes a renamed executable and its claim, publishes nothing and writes nothing", async () => {
    stored(EXE);
    await expect(
      commitImageUpload(cover, `covers/cp1/${KEY}.jpg`),
    ).resolves.toEqual({ ok: false, code: "IMAGE_CONTENT_MISMATCH" });
    expect(lastClaim()).toMatch(CLAIM("covers/cp1", "profile-media"));
    expect(calls).toEqual([
      `copy:${stagedCover}->${lastClaim()}`,
      `delete:${stagedCover}`,
      `delete:${lastClaim()}`,
    ]);
    expect(copied).toEqual([]);
    expect(profile.coverImagePath).toBeNull();
  });

  it("stores the public URL of a fresh key by a swap that carries the owner, and purges the profile page", async () => {
    stored(JPEG);
    const result = await commitImageUpload(cover, `covers/cp1/${KEY}.jpg`);
    expect(lastCopy().slice("covers/cp1/".length)).toMatch(FRESH);
    expect(lastCopy().startsWith(`covers/cp1/${KEY}.`)).toBe(true);
    const url = publicImageUrl("profile-media", lastCopy());
    expect(result).toEqual({ ok: true, url });
    expect(mockProfileUpdateMany.mock.calls[0][0].where).toEqual({
      id: "cp1",
      userId: "u1",
      coverImagePath: null,
      user: { erasedAt: null },
    });
    expect(profile.coverImagePath).toBe(url);
    // The bytes checked are the claim's, never the staged key's.
    expect(lastClaim()).toMatch(CLAIM("covers/cp1", "profile-media"));
    expect(mockHead.mock.calls).toEqual([
      ["upload-staging", lastClaim().slice("upload-staging/".length)],
    ]);
    expect(mockPurgeExpert).toHaveBeenCalledWith("cp1");
  });

  it("replaces: deletes the previous cover only after the write", async () => {
    profile.coverImagePath = publicImageUrl(
      "profile-media",
      `covers/cp1/${OTHER}.jpg`,
    );
    stored(JPEG);
    await commitImageUpload(cover, coverKey);
    expect(calls).toEqual([
      `copy:${stagedCover}->${lastClaim()}`,
      `copy:${lastClaim()}->profile-media/${lastCopy()}`,
      `delete:${lastClaim()}`,
      "write",
      `delete:${stagedCover}`,
      `delete:profile-media/covers/cp1/${OTHER}.jpg`,
    ]);
  });

  it("a cover owner whose user is not the profile's writes nothing and deletes only its own copy", async () => {
    stored(JPEG);
    await expect(
      commitImageUpload(
        { ...cover, userId: "u2" } as ImageOwner,
        `covers/cp1/${KEY}.jpg`,
      ),
    ).resolves.toEqual({ ok: false, code: "IMAGE_CHANGED" });
    expect(profile.coverImagePath).toBeNull();
    // Its claim and its own public copy go; the staged object stays for a retry.
    expect(mockDeleteAsset.mock.calls).toEqual([
      ["upload-staging", lastClaim().slice("upload-staging/".length)],
      ["profile-media", lastCopy()],
    ]);
  });

  it("attaches nothing for an owner erased while the commit was in flight, and removes the published and staged objects", async () => {
    stored(JPEG);
    mockOwner.erased = true;
    await expect(commitImageUpload(cover, coverKey)).resolves.toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(profile.coverImagePath).toBeNull();
    expect(calls).toEqual([
      `copy:${stagedCover}->${lastClaim()}`,
      `copy:${lastClaim()}->profile-media/${lastCopy()}`,
      `delete:${lastClaim()}`,
      `delete:profile-media/${lastCopy()}`,
      `delete:${stagedCover}`,
    ]);
    expect(mockPurgeExpert).not.toHaveBeenCalled();
  });

  it("remove clears the column, then deletes the object", async () => {
    profile.coverImagePath = publicImageUrl(
      "profile-media",
      `covers/cp1/${KEY}.jpg`,
    );
    await expect(removeImage(cover)).resolves.toEqual({
      ok: true,
      removed: true,
    });
    expect(calls).toEqual([
      "write",
      `delete:profile-media/covers/cp1/${KEY}.jpg`,
    ]);
    expect(profile.coverImagePath).toBeNull();
  });
});

describe("DISPLAY_IMAGE replace", () => {
  it("deletes the previous display image only after the write", async () => {
    user.profileDisplayImage = publicImageUrl(
      "profile-images",
      `display/u1/${OTHER}.jpg`,
    );
    stored(JPEG);
    await expect(
      commitImageUpload(
        { target: "DISPLAY_IMAGE", userId: "u1" },
        `display/u1/${KEY}.jpg`,
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(lastCopy().startsWith(`display/u1/${KEY}.`)).toBe(true);
    expect(calls).toEqual([
      `copy:${stagedDisplay}->${lastClaim()}`,
      `copy:${lastClaim()}->profile-images/${lastCopy()}`,
      `delete:${lastClaim()}`,
      "write",
      `delete:${stagedDisplay}`,
      `delete:profile-images/display/u1/${OTHER}.jpg`,
    ]);
  });

  it("attaches nothing for an owner erased while the commit was in flight, and removes the published and staged objects", async () => {
    stored(JPEG);
    mockOwner.erased = true;
    await expect(
      commitImageUpload({ target: "DISPLAY_IMAGE", userId: "u1" }, displayKey),
    ).resolves.toEqual({ ok: false, code: "FORBIDDEN" });
    expect(user.profileDisplayImage).toBeNull();
    expect(lastCopy().startsWith(`display/u1/${KEY}.`)).toBe(true);
    expect(calls).toEqual([
      `copy:${stagedDisplay}->${lastClaim()}`,
      `copy:${lastClaim()}->profile-images/${lastCopy()}`,
      `delete:${lastClaim()}`,
      `delete:profile-images/${lastCopy()}`,
      `delete:${stagedDisplay}`,
    ]);
  });

  it("deletes a renamed executable and its claim, and publishes nothing", async () => {
    stored(EXE);
    await expect(
      commitImageUpload(
        { target: "DISPLAY_IMAGE", userId: "u1" },
        `display/u1/${KEY}.jpg`,
      ),
    ).resolves.toEqual({ ok: false, code: "IMAGE_CONTENT_MISMATCH" });
    expect(lastClaim()).toMatch(CLAIM("display/u1", "profile-images"));
    expect(calls).toEqual([
      `copy:${stagedDisplay}->${lastClaim()}`,
      `delete:${stagedDisplay}`,
      `delete:${lastClaim()}`,
    ]);
    expect(copied).toEqual([]);
  });
});
