/** Stands in for lib/compliance/erasure/profile-files in erasure suites that pin something else: no row, no storage call. */
import { vi } from "vitest";
export const scrubProfileFilesTx = vi.fn(async function () {
  return {
    "profile-images": [],
    "profile-media": [],
    documents: [],
  };
});
export const purgeProfileFiles = vi.fn(async () => []);
export const retryProfileFiles = vi.fn(async () => []);
