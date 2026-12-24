/** @vitest-environment node */
import { afterEach, expect, it, vi } from "vitest";
import { firstIdAt, newId } from "@/lib/ids/new-id";

const V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Each test starts on a later millisecond than the last, so the module's counter state never carries over.
let clock = Date.UTC(2030, 0, 1);
function freezeAt(ms: number) {
  return vi.spyOn(Date, "now").mockReturnValue(ms);
}

afterEach(() => vi.restoreAllMocks());

it("is a UUIDv7: version nibble 7, variant bits 10, lowercase hex", () => {
  const ids = Array.from({ length: 1_000 }, () => newId());
  for (const id of ids) expect(id).toMatch(V7);
  expect(new Set(ids).size).toBe(ids.length);
});

it("carries the Unix-ms timestamp in its first 48 bits (RFC 9562 appendix A.6)", async () => {
  freezeAt(0x017f22e279b0);
  vi.resetModules();
  const fresh = await import("@/lib/ids/new-id");
  expect(fresh.newId().startsWith("017f22e2-79b0-7")).toBe(true);
});

it("sorts in mint order within one millisecond", () => {
  clock += 1_000;
  freezeAt(clock);
  const ids = Array.from({ length: 10_000 }, () => newId());
  expect(new Set(ids).size).toBe(ids.length);
  expect([...ids].sort()).toEqual(ids);
});

it("keeps sorting in mint order when the clock steps back", () => {
  clock += 1_000;
  const now = freezeAt(clock);
  const before = newId();
  now.mockReturnValue(clock - 5);
  const after = newId();
  expect(after > before).toBe(true);
  expect(after.slice(0, 13)).toBe(before.slice(0, 13));
});

it("firstIdAt is the smallest v7 of its millisecond: every id minted then sorts at or after it", () => {
  clock += 1_000;
  freezeAt(clock);
  const floor = firstIdAt(clock);
  expect(floor).toMatch(V7);
  expect(newId() >= floor).toBe(true);
  expect(firstIdAt(clock - 1) < floor).toBe(true);
});
