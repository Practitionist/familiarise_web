/**
 * Imported for its effect, ahead of `allocate`: the in-transaction availability
 * re-read has its own suite, so an allocator suite isolates the allocator from it.
 */
jest.mock("../../lib/booking/allocation/coverage", () => ({
  assertSlotsStillPublished: jest.fn(async () => undefined),
}));
