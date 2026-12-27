/**
 * @vitest-environment node
 */
/**
 * The availability read is keyed per learner, so two buyers never share an
 * answer that carries one buyer's own busy times.
 */
import { describe, expect, it } from "vitest";
import { availabilityQueryKey } from "@/lib/scheduling/use-availability-window";

describe("availabilityQueryKey learnerUserId scoping", () => {
  it("omits learnerUserId when not provided and appends it when provided", () => {
    const start = new Date("2026-10-20T00:00:00.000Z");
    const end = new Date("2026-10-26T23:59:59.999Z");

    expect(availabilityQueryKey("expert-1", start, end, "UTC")).toEqual([
      "availability",
      "expert-1",
      start.toISOString(),
      end.toISOString(),
      "UTC",
    ]);

    expect(
      availabilityQueryKey("expert-1", start, end, "UTC", "user-42"),
    ).toEqual([
      "availability",
      "expert-1",
      start.toISOString(),
      end.toISOString(),
      "UTC",
      "user-42",
    ]);
  });
});
