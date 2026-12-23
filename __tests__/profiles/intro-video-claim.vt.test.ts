/** @vitest-environment node */
/**
 * An intro video commit probes a private claim copy of the staged object and
 * publishes from it, and deletes its published copy only when its write is
 * known not to have happened: a lost commit acknowledgement keeps the video
 * the column names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXE_BYTES,
  claimCopies,
  claimsLeft,
  fakeStorage,
} from "../fixtures/fake-object-storage";
import { audio, box, concat, ftyp, mdat, mvhd, video } from "../fixtures/mp4";

const SUPABASE = "https://proj.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const mockRow = vi.hoisted(() => ({
  id: "cp1",
  userId: "u1",
  videoIntroPath: null as string | null,
  videoIntroDurationSeconds: null as number | null,
  videoIntroUrl: null as string | null,
}));
const mockHooks = vi.hoisted(() => ({
  /** The write lands and then throws, as a lost commit acknowledgement does. */
  failAfterWrite: false,
  /** Another write moves the column first, so this compare-and-swap matches nothing. */
  moveBeforeWrite: null as string | null,
}));

vi.mock(
  "@/lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
        "../fixtures/fake-object-storage",
      )
    ).fakeStorageCore,
);
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("@/lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    expertProfile: {
      findFirst: vi.fn(async function () {
        return {
          videoIntroPath: mockRow.videoIntroPath,
          videoIntroDurationSeconds: mockRow.videoIntroDurationSeconds,
        };
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { videoIntroPath: string | null };
          data: Partial<typeof mockRow>;
        }) => {
          if (mockHooks.moveBeforeWrite) {
            mockRow.videoIntroPath = mockHooks.moveBeforeWrite;
            mockHooks.moveBeforeWrite = null;
          }
          if (mockRow.videoIntroPath !== where.videoIntroPath) {
            return { count: 0 };
          }
          Object.assign(mockRow, data);
          if (mockHooks.failAfterWrite) {
            mockHooks.failAfterWrite = false;
            throw new Error("Connection terminated unexpectedly");
          }
          return { count: 1 };
        },
      ),
    },
    user: {
      findUnique: vi.fn(async function () {
        return { erasedAt: null };
      }),
    },
    // The owner is not erased: the share lock finds the user's row.
    $queryRaw: vi.fn(async () => [{ id: "u1" }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: db };
});

import {
  commitIntroVideo,
  createIntroVideoUpload,
} from "@/lib/profiles/intro-video";

const owner = { expertProfileId: "cp1", userId: "u1" };
const PUBLIC = `${SUPABASE}/storage/v1/object/public/profile-media/`;
const MP4 = concat(
  ftyp(),
  box("moov", mvhd(90_000, 1000), video("avc1"), audio()),
  mdat(2048),
);
const staged = (grant: string) =>
  fakeStorage.has("upload-staging", `profile-media/${grant}`);
const columnKey = () => (mockRow.videoIntroPath ?? "").slice(PUBLIC.length);

/** Signs an intro video grant and puts `bytes` where its link points; returns the grant. */
async function upload(bytes: Uint8Array = MP4): Promise<string> {
  const minted = await createIntroVideoUpload(owner, {
    mimeType: "video/mp4",
    sizeBytes: bytes.length,
  });
  if (!minted.ok) throw new Error(minted.code);
  fakeStorage.put("upload-staging", `profile-media/${minted.path}`, bytes);
  return minted.path;
}

beforeEach(() => {
  fakeStorage.reset();
  Object.assign(mockRow, {
    videoIntroPath: null,
    videoIntroDurationSeconds: null,
    videoIntroUrl: null,
  });
  mockHooks.failAfterWrite = false;
  mockHooks.moveBeforeWrite = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

describe("the private claim", () => {
  it("publishes the probed bytes when the staged object is replaced between the probe and the publish", async () => {
    const grant = await upload();
    fakeStorage.hooks.afterRead = () => {
      fakeStorage.hooks.afterRead = null;
      fakeStorage.objects.delete(`upload-staging/profile-media/${grant}`);
      fakeStorage.put("upload-staging", `profile-media/${grant}`, EXE_BYTES);
    };
    expect(await commitIntroVideo(owner, grant)).toMatchObject({ ok: true });
    expect(fakeStorage.objects.get(`profile-media/${columnKey()}`)).toEqual(
      MP4,
    );
  });

  it("probes the claim, never the staged key", async () => {
    const grant = await upload();
    const read = vi.mocked(globalThis.fetch, { deep: true });
    expect(await commitIntroVideo(owner, grant)).toMatchObject({ ok: true });
    const urls = read.mock.calls.map(([input]) =>
      decodeURIComponent(String(input)),
    );
    expect(urls.length).toBeGreaterThan(1);
    expect(urls.every((u) => u.includes(".claim-"))).toBe(true);
  });

  it("deletes the claim after a success", async () => {
    const grant = await upload();
    expect(await commitIntroVideo(owner, grant)).toMatchObject({ ok: true });
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes the claim and the staged object after a refusal", async () => {
    const grant = await upload(EXE_BYTES);
    expect(await commitIntroVideo(owner, grant)).toMatchObject({ ok: false });
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes the claim and keeps the staged object after a failed publish", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("profile-media/");
    expect(await commitIntroVideo(owner, grant)).toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(true);
    expect(mockRow.videoIntroPath).toBeNull();
  });

  it("answers a claim copy that cannot be made as an unavailable staged object", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("upload-staging/");
    expect(await commitIntroVideo(owner, grant)).toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(staged(grant)).toBe(true);
    expect(fakeStorage.keys("profile-media")).toEqual([]);
  });

  it("refuses a claim key as a commit path before any storage call", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("profile-media/");
    await commitIntroVideo(owner, grant);
    const [claim] = claimCopies();
    expect(claim).toBeDefined();
    const claimPath = claim!.slice("upload-staging/profile-media/".length);
    fakeStorage.put("upload-staging", `profile-media/${claimPath}`, MP4);
    fakeStorage.hooks.failCopy = false;
    fakeStorage.calls.length = 0;
    expect(await commitIntroVideo(owner, claimPath)).toEqual({
      ok: false,
      code: "VIDEO_PATH_INVALID",
    });
    expect(fakeStorage.calls).toEqual([]);
  });

  it("answers a replay of the grant the column holds before any storage call", async () => {
    const grant = await upload();
    await commitIntroVideo(owner, grant);
    fakeStorage.calls.length = 0;
    expect(await commitIntroVideo(owner, grant)).toMatchObject({ ok: true });
    expect(fakeStorage.calls).toEqual([]);
  });
});

describe("a lost acknowledgement", () => {
  it("keeps the saved video and the staged object, and the retry answers success with the video", async () => {
    const grant = await upload();
    mockHooks.failAfterWrite = true;
    await expect(commitIntroVideo(owner, grant)).rejects.toThrow(
      "Connection terminated",
    );
    expect(fakeStorage.has("profile-media", columnKey())).toBe(true);
    expect(staged(grant)).toBe(true);
    expect(await commitIntroVideo(owner, grant)).toMatchObject({
      ok: true,
      url: mockRow.videoIntroPath,
    });
    expect(fakeStorage.has("profile-media", columnKey())).toBe(true);
  });

  it("a compare-and-swap that matched no row deletes only its copy and keeps the staged object", async () => {
    const grant = await upload();
    const other = "intro/cp1/other.mp4";
    fakeStorage.put("profile-media", other, MP4);
    mockHooks.moveBeforeWrite = `${PUBLIC}${other}`;
    expect(await commitIntroVideo(owner, grant)).toEqual({
      ok: false,
      code: "VIDEO_CHANGED",
    });
    expect(fakeStorage.keys("profile-media")).toEqual([other]);
    expect(staged(grant)).toBe(true);
  });
});
