/**
 * @vitest-environment node
 */

import { expect, it, vi } from "vitest";
import {
  createQueryDigest,
  summarizeSql,
} from "@/lib/observability/prisma-query-digest";

const ONE_BY_ID =
  'SELECT "public"."Plan"."id" FROM "public"."Plan" WHERE "id" = $1';
const SLOW = 'UPDATE "public"."Appointment" SET "status" = $1 WHERE "id" = $2';

function setup(overrides: { n1Repeats?: number } = {}) {
  let t = 0;
  const emit = vi.fn();
  const digest = createQueryDigest({
    slowMs: 500,
    windowMs: 60_000,
    burstGapMs: 1_000,
    now: () => t,
    emit,
    ...overrides,
  });
  return {
    emit,
    digest,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

it("keeps only the verb and table of a statement", () => {
  expect(summarizeSql(SLOW)).toBe("UPDATE Appointment");
  expect(summarizeSql(ONE_BY_ID)).toBe("SELECT Plan");
});

it("emits nothing per query, and one grouped line per window", () => {
  const { emit, digest, advance } = setup();
  for (let i = 0; i < 3; i++) {
    digest.record({ query: SLOW, duration: 900 + i * 100 });
    advance(10);
  }
  expect(emit).not.toHaveBeenCalled();

  advance(60_000);
  digest.record({ query: ONE_BY_ID, duration: 3 });
  expect(emit).toHaveBeenCalledTimes(1);
  const [line, attrs] = emit.mock.calls[0];
  expect(line).toContain("[Prisma:QUERY_DIGEST]");
  expect(line).toContain("UPDATE Appointment x3 max 1100ms");
  expect(line).not.toContain("$1");
  expect(attrs).toMatchObject({ statements: 3, slowCount: 3, n1Suspects: 0 });
});

it("flags one SQL text repeated within a burst as an N+1 suspect", () => {
  const { emit, digest, advance } = setup();
  for (let i = 0; i < 12; i++) {
    digest.record({ query: ONE_BY_ID, duration: 4 });
    advance(5);
  }
  advance(60_000);
  digest.record({ query: SLOW, duration: 1 });
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit.mock.calls[0][0]).toContain("SELECT Plan x12 in 1 burst(s)");
  expect(emit.mock.calls[0][1]).toMatchObject({ n1Suspects: 1, slowCount: 0 });
});

it("does not count repeats split across bursts, and stays silent with nothing to report", () => {
  const { emit, digest, advance } = setup();
  for (let i = 0; i < 12; i++) {
    digest.record({ query: ONE_BY_ID, duration: 4 });
    advance(2_000);
  }
  advance(60_000);
  digest.record({ query: ONE_BY_ID, duration: 4 });
  expect(emit).not.toHaveBeenCalled();
});

it("still reports an N+1 on an instance that never goes quiet", () => {
  const { emit, digest, advance } = setup();
  // A statement every 100 ms for over a window: the gap never exceeds
  // burstGapMs, so only the burst length cap closes bursts.
  for (let i = 0; i < 700; i++) {
    digest.record({ query: ONE_BY_ID, duration: 2 });
    advance(100);
  }
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit.mock.calls[0][1]).toMatchObject({ n1Suspects: 1 });
  expect(emit.mock.calls[0][0]).toMatch(/SELECT Plan x\d+ in \d+ burst\(s\)/);
});
