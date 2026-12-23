/** @vitest-environment node */
/**
 * The claim a commit checks: a key minted per attempt in the grant's staged
 * folder under the grant's prefix, never a commit path, deleted when the
 * attempt ends and otherwise swept with every staged object after 24 hours.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PDF_BYTES,
  claimCopies,
  claimsLeft,
  fakeStorage,
} from "../fixtures/fake-object-storage";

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
vi.mock("@/lib/cron/with-cron-lock", () => ({
  withCronLock: vi.fn(),
  LONG_JOB_TTL_MS: 1,
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { planStagingSweep } from "@/scripts/cleanup/reconcile-document-storage";
import {
  grantKeyPrefix,
  isGrantKey,
  isKeyOfGrant,
  stagedFolder,
  withStagedClaim,
} from "@/lib/storage/upload-staging";

const FOLDER = "verification/u1";
const GRANT = `${FOLDER}/11111111-2222-4333-8444-555555555555.pdf`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

beforeEach(() => {
  fakeStorage.reset();
  fakeStorage.put("upload-staging", `documents/${GRANT}`, PDF_BYTES);
});

async function claimedPath(): Promise<string> {
  await withStagedClaim("documents", GRANT, "test", async () => undefined);
  const [claim] = claimCopies();
  return claim!.slice("upload-staging/documents/".length);
}

it("mints the claim in the grant's staged folder under the grant's prefix", async () => {
  const claim = await claimedPath();
  expect(claim).toMatch(
    new RegExp(
      `^${FOLDER}/11111111-2222-4333-8444-555555555555\\.claim-${UUID}\\.pdf$`,
    ),
  );
  expect(claim.startsWith(grantKeyPrefix(GRANT))).toBe(true);
  expect(isKeyOfGrant(claim, GRANT)).toBe(true);
});

it("never accepts a claim as a commit path", async () => {
  expect(isGrantKey(FOLDER, await claimedPath())).toBe(false);
});

it("mints a new claim per attempt and deletes each when its attempt ends, even by a throw", async () => {
  await withStagedClaim("documents", GRANT, "test", async () => undefined);
  await expect(
    withStagedClaim("documents", GRANT, "test", async () => {
      throw new Error("check crashed");
    }),
  ).rejects.toThrow("check crashed");
  const [first, second] = claimCopies();
  expect(first).not.toBe(second);
  expect(claimsLeft()).toEqual([]);
  expect(fakeStorage.has("upload-staging", `documents/${GRANT}`)).toBe(true);
});

it("leaves a claim a crash left behind to the staging sweep after 24 hours", async () => {
  const claim = `documents/${await claimedPath()}`;
  const now = new Date("2026-11-30T12:00:00Z");
  const old = new Date(now.getTime() - 25 * 60 * 60 * 1000);
  expect(
    planStagingSweep([{ path: claim, name: "c", createdAt: old }], now, 500),
  ).toEqual([claim]);
});

describe("stagedFolder", () => {
  it("names the staged folder that holds the folder's grants and their claims", async () => {
    const claim = await claimedPath();
    const folder = stagedFolder("documents", FOLDER);
    expect(folder).toBe(`documents/${FOLDER}`);
    expect(`documents/${GRANT}`.startsWith(`${folder}/`)).toBe(true);
    expect(`documents/${claim}`.startsWith(`${folder}/`)).toBe(true);
  });

  it.each([
    ["a grant key", GRANT],
    [
      "a claim key",
      `${FOLDER}/11111111-2222-4333-8444-555555555555.claim-x.pdf`,
    ],
    ["a published key", `${FOLDER}/11111111-2222-4333-8444-555555555555.k.pdf`],
    ["a parent reference", `${FOLDER}/..`],
    ["a trailing slash", `${FOLDER}/`],
    ["an empty folder", ""],
  ])("refuses %s, so it never names a staged object", (_label, folder) => {
    expect(() => stagedFolder("documents", folder)).toThrow(RangeError);
  });
});
