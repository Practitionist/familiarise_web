/**
 * @vitest-environment node
 */

/** Once the account row is gone, the wait for late uploads counts from when the file step was staged. */
import { expect, it } from "vitest";

import {
  LATE_WRITE_WINDOW_MS,
  storedFilesConfirmableAt,
} from "@/lib/compliance/erasure/storage-hold";

it("ends for a removed account, so its file step can be confirmed", async () => {
  const gone = {
    user: { findUnique: async () => null },
    recording: { findFirst: async () => null },
  } as unknown as Parameters<typeof storedFilesConfirmableAt>[0];
  const stagedAt = new Date("2026-01-01T00:00:00Z");

  expect(await storedFilesConfirmableAt(gone, "u1", stagedAt)).toEqual(
    new Date(stagedAt.getTime() + LATE_WRITE_WINDOW_MS),
  );
});
