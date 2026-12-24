/**
 * Imported for its effect, ahead of `allocate`: the in-transaction availability
 * re-read has its own suite, so an allocator suite isolates the allocator from it.
 */
import { vi } from "vitest";
vi.mock("../../lib/booking/allocation/coverage", () => ({
  assertSlotsStillPublished: vi.fn(async () => undefined),
}));
