/**
 * @vitest-environment node
 */

/**
 * An image or intro video commit in flight while erasure purges the owner's
 * folders. The purge empties the staged folders first, so a commit copying
 * after that finds no source and publishes nothing, and a copy that landed
 * before it is in the public listing that follows. Storage is the in-memory
 * fake and Prisma a stub; nothing leaves the process.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { audio, box, concat, ftyp, mdat, mvhd, video } from "../fixtures/mp4";

const mockState: { erased: boolean; writes: string[] } = vi.hoisted(() => ({
  erased: false,
  writes: [],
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
vi.mock("@/lib/prisma", () => {
  const none = {
    findMany: vi.fn(async () => []),
    updateManyAndReturn: vi.fn(async () => []),
  };
  const db: Record<string, unknown> = {
    user: {
      findUnique: vi.fn(async function () {
        return {
          erasedAt: mockState.erased ? new Date(0) : null,
          image: null,
          profileDisplayImage: null,
        };
      }),
      updateMany: vi.fn(async () => {
        mockState.writes.push("user");
        return { count: 1 };
      }),
    },
    expertProfile: {
      findUnique: vi.fn(async function () {
        return { id: "cp1" };
      }),
      findFirst: vi.fn(async function () {
        return {
          videoIntroPath: null,
          videoIntroDurationSeconds: null,
        };
      }),
      updateMany: vi.fn(async () => {
        mockState.writes.push("expertProfile");
        return { count: 1 };
      }),
    },
    appointment: none,
    consultationPlan: none,
    mentorshipPlan: none,
    webinarPlan: none,
    classPlan: none,
    digitalProduct: none,
    // The owner's share lock reads no row once the owner is erased.
    $queryRaw: vi.fn(async () => (mockState.erased ? [] : [{ id: "u1" }])),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: db };
});
vi.mock("@/lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
  purgeDigitalProductSurfaces: vi.fn(),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

import prisma from "@/lib/prisma";
import { purgeProfileFiles } from "@/lib/compliance/erasure/profile-files";
import { commitIntroVideo } from "@/lib/profiles/intro-video";
import { commitImageUpload } from "@/lib/storage/image-upload";
import { withStagedClaim } from "@/lib/storage/upload-staging";
import {
  PDF_BYTES,
  PNG_BYTES,
  fakeStorage,
} from "../fixtures/fake-object-storage";

const USER = "u1";
const PROFILE = "cp1";
const G = "11111111-2222-4333-8444-555555555555";
const AVATAR = `avatars/${USER}/${G}.png`;
const INTRO = `intro/${PROFILE}/${G}.mp4`;
const MP4 = concat(
  ftyp(),
  box("moov", mvhd(90_000, 1000), video("avc1"), audio()),
  mdat(2048),
);

beforeEach(() => {
  vi.clearAllMocks();
  fakeStorage.reset();
  mockState.erased = false;
  mockState.writes.length = 0;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

describe("purgeProfileFiles against a commit in flight", () => {
  it.each([
    ["profile-images", AVATAR, PNG_BYTES],
    ["profile-media", INTRO, MP4],
  ])(
    "deletes a %s copy that lands as the staged purge deletes its source",
    async (bucket, grant, bytes) => {
      fakeStorage.put("upload-staging", `${bucket}/${grant}`, bytes);
      // The commit's claim and copy read the source before the staged delete and land just as it runs.
      let started = false;
      let landed: string | null = null;
      fakeStorage.hooks.beforeRemove = async (removing) => {
        if (removing !== "upload-staging" || started) return;
        started = true;
        landed = await withStagedClaim(
          bucket,
          grant,
          "in-flight-commit",
          async (claim) => (await claim.publish())?.key ?? null,
        );
      };

      const failures = await purgeProfileFiles(prisma, USER);

      expect(landed).toMatch(new RegExp(`^${grant.slice(0, -4)}\\.`));
      expect(failures).toEqual([]);
      expect(fakeStorage.keys(bucket)).toEqual([]);
      expect(fakeStorage.keys("upload-staging")).toEqual([]);
    },
  );
});

describe("a commit whose claim copy runs after the staged purge", () => {
  /** Erasure scrubs and purges just before the commit claims its staged object. */
  function eraseBeforeCopy() {
    fakeStorage.hooks.beforeCopy = async () => {
      fakeStorage.hooks.beforeCopy = null;
      mockState.erased = true;
      await purgeProfileFiles(prisma, USER);
    };
  }

  it("fails the avatar copy and publishes nothing", async () => {
    fakeStorage.put("upload-staging", `profile-images/${AVATAR}`, PNG_BYTES);
    eraseBeforeCopy();

    const result = await commitImageUpload(
      { target: "AVATAR", userId: USER },
      AVATAR,
    );

    // The claim copy finds no staged object, so there is nothing to check or publish.
    expect(result).toEqual({ ok: false, code: "IMAGE_NOT_UPLOADED" });
    expect(fakeStorage.keys("profile-images")).toEqual([]);
    expect(fakeStorage.keys("upload-staging")).toEqual([]);
    expect(mockState.writes).toEqual([]);
  });

  it("fails the intro video copy and publishes nothing", async () => {
    fakeStorage.put("upload-staging", `profile-media/${INTRO}`, MP4);
    eraseBeforeCopy();

    const result = await commitIntroVideo(
      { expertProfileId: PROFILE, userId: USER },
      INTRO,
    );

    expect(result).toEqual({ ok: false, code: "VIDEO_NOT_UPLOADED" });
    expect(fakeStorage.keys("profile-media")).toEqual([]);
    expect(fakeStorage.keys("upload-staging")).toEqual([]);
    expect(mockState.writes).toEqual([]);
  });
});

describe("purgeProfileFiles and the claims a crashed commit left", () => {
  const CLAIM = "99999999-8888-4777-8666-555555555555";

  it("deletes every claim in the owner's staged folders, staging before the public buckets", async () => {
    const claims = [
      `profile-images/avatars/${USER}/${G}.claim-${CLAIM}.png`,
      `profile-media/intro/${PROFILE}/${G}.claim-${CLAIM}.mp4`,
      `documents/certifications/${USER}/cert1/${G}.claim-${CLAIM}.pdf`,
      `documents/verification/${USER}/${G}.claim-${CLAIM}.pdf`,
    ];
    for (const claim of claims) {
      fakeStorage.put("upload-staging", claim, PDF_BYTES);
    }
    fakeStorage.put("profile-images", `avatars/${USER}/${G}.k.png`, PNG_BYTES);

    const failures = await purgeProfileFiles(prisma, USER);

    expect(failures).toEqual([]);
    expect(fakeStorage.keys("upload-staging")).toEqual([]);
    expect(fakeStorage.keys("profile-images")).toEqual([]);
    const removes = fakeStorage.calls.filter((c) => c.startsWith("remove:"));
    const lastStaged = removes.findLastIndex((c) =>
      c.startsWith("remove:upload-staging/"),
    );
    const firstPublic = removes.findIndex(
      (c) => !c.startsWith("remove:upload-staging/"),
    );
    expect(lastStaged).toBeLessThan(firstPublic);
  });
});
