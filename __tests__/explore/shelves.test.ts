/** @vitest-environment node */
import { describe, expect, it } from "vitest";

import {
  countsWorthShowing,
  rowLayout,
  showsShelves,
} from "@/lib/explore/shelves";

describe("rows for a small catalogue", () => {
  it.each([
    [0, "none"],
    [2, "none"],
    [3, "still"],
    [7, "still"],
    [8, "moving"],
  ] as const)("%i cards make a %s row", (count, layout) => {
    expect(rowLayout(count)).toBe(layout);
  });

  it("adds shelves only once they would differ from the list", () => {
    expect(showsShelves(11)).toBe(false);
    expect(showsShelves(12)).toBe(true);
  });

  it("keeps small totals quiet but never hides an earned rating", () => {
    const stats = [
      { key: "experts", value: 4 },
      { key: "rating", value: 4.8 },
      { key: "sessions", value: 10 },
    ];
    expect(countsWorthShowing(stats).map((s) => s.key)).toEqual([
      "rating",
      "sessions",
    ]);
  });
});
