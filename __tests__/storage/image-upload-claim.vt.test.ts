/** @vitest-environment node */
/**
 * An image commit checks a private claim copy of the staged object and
 * publishes from that claim, so the public object holds the bytes that were
 * checked even when the staged key is deleted and uploaded again meanwhile.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  EXE_BYTES,
  PNG_BYTES,
  claimCopies,
  claimsLeft,
  fakeStorage,
} from "../fixtures/fake-object-storage";

const SUPABASE = "https://proj.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const column: { image: string | null } = vi.hoisted(() => ({ image: null }));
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
  purgeDigitalProductSurfaces: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    user: {
      findUnique: vi.fn(async function () {
        return {
          image: column.image,
          profileDisplayImage: null,
        };
      }),
      updateMany: vi.fn(
        async (args: {
          where: { image: string | null };
          data: { image: string | null };
        }) => {
          if (column.image !== args.where.image) return { count: 0 };
          column.image = args.data.image;
          return { count: 1 };
        },
      ),
    },
    // The owner is not erased: the share lock finds the user's row.
    $queryRaw: vi.fn(async () => [{ id: "u1" }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: db };
});

import {
  commitImageUpload,
  createImageUpload,
  type ImageOwner,
} from "@/lib/storage/image-upload";

const avatar: ImageOwner = { target: "AVATAR", userId: "u1" };
const PUBLIC = `${SUPABASE}/storage/v1/object/public/profile-images/`;
const staged = (grant: string) =>
  fakeStorage.has("upload-staging", `profile-images/${grant}`);

/** Signs an avatar upload and puts `bytes` where its link points; returns the grant. */
async function upload(bytes: Uint8Array = PNG_BYTES): Promise<string> {
  const minted = await createImageUpload(avatar, {
    mimeType: "image/png",
    sizeBytes: bytes.length,
  });
  if (!minted.ok) throw new Error(minted.code);
  fakeStorage.put("upload-staging", `profile-images/${minted.path}`, bytes);
  return minted.path;
}

beforeEach(() => {
  fakeStorage.reset();
  column.image = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

it("publishes the checked bytes when the staged object is replaced between the check and the publish", async () => {
  const grant = await upload();
  fakeStorage.hooks.afterRead = () => {
    fakeStorage.hooks.afterRead = null;
    fakeStorage.objects.delete(`upload-staging/profile-images/${grant}`);
    fakeStorage.put("upload-staging", `profile-images/${grant}`, EXE_BYTES);
  };
  expect(await commitImageUpload(avatar, grant)).toMatchObject({ ok: true });
  const key = column.image!.slice(PUBLIC.length);
  expect(fakeStorage.objects.get(`profile-images/${key}`)).toEqual(PNG_BYTES);
});

it("deletes the claim after a success", async () => {
  const grant = await upload();
  expect(await commitImageUpload(avatar, grant)).toMatchObject({ ok: true });
  expect(claimCopies()).toHaveLength(1);
  expect(claimsLeft()).toEqual([]);
  expect(staged(grant)).toBe(false);
});

it("deletes the claim and the staged object after a refusal", async () => {
  const grant = await upload(EXE_BYTES);
  expect(await commitImageUpload(avatar, grant)).toEqual({
    ok: false,
    code: "IMAGE_CONTENT_MISMATCH",
  });
  expect(claimCopies()).toHaveLength(1);
  expect(claimsLeft()).toEqual([]);
  expect(staged(grant)).toBe(false);
});

it("deletes the claim and keeps the staged object after a failed publish", async () => {
  const grant = await upload();
  fakeStorage.hooks.failCopy = (to) => to.startsWith("profile-images/");
  expect(await commitImageUpload(avatar, grant)).toEqual({
    ok: false,
    code: "STORAGE_UNAVAILABLE",
  });
  expect(claimCopies()).toHaveLength(1);
  expect(claimsLeft()).toEqual([]);
  expect(staged(grant)).toBe(true);
  expect(column.image).toBeNull();
});

it("answers a claim copy that cannot be made as an unavailable staged object, and a missing one as not uploaded", async () => {
  const grant = await upload();
  fakeStorage.hooks.failCopy = (to) => to.startsWith("upload-staging/");
  expect(await commitImageUpload(avatar, grant)).toEqual({
    ok: false,
    code: "STORAGE_UNAVAILABLE",
  });
  expect(staged(grant)).toBe(true);
  fakeStorage.hooks.failCopy = false;
  fakeStorage.objects.delete(`upload-staging/profile-images/${grant}`);
  expect(await commitImageUpload(avatar, grant)).toEqual({
    ok: false,
    code: "IMAGE_NOT_UPLOADED",
  });
  expect(column.image).toBeNull();
  expect(fakeStorage.keys("profile-images")).toEqual([]);
});

it("refuses a claim key as a commit path before any storage call", async () => {
  const grant = await upload();
  fakeStorage.hooks.failCopy = (to) => to.startsWith("profile-images/");
  await commitImageUpload(avatar, grant);
  const [claim] = claimCopies();
  expect(claim).toBeDefined();
  const claimPath = claim!.slice("upload-staging/profile-images/".length);
  fakeStorage.put("upload-staging", `profile-images/${claimPath}`, PNG_BYTES);
  fakeStorage.hooks.failCopy = false;
  fakeStorage.calls.length = 0;
  expect(await commitImageUpload(avatar, claimPath)).toEqual({
    ok: false,
    code: "IMAGE_PATH_INVALID",
  });
  expect(fakeStorage.calls).toEqual([]);
});

it("answers a replay of the grant the column holds before any storage call", async () => {
  const grant = await upload();
  await commitImageUpload(avatar, grant);
  fakeStorage.calls.length = 0;
  expect(await commitImageUpload(avatar, grant)).toEqual({
    ok: false,
    code: "IMAGE_ALREADY_COMMITTED",
  });
  expect(fakeStorage.calls).toEqual([]);
});
