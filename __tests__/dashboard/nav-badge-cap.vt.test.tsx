/**
 * A nav badge never grows past two digits: 100 or more reads "99+", in the
 * sidebar pill, in the collapsed rail's tooltip and on the phone tabs, which
 * all format through one function.
 */
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { formatNavBadge } from "@/components/dashboard/CollapsibleSidebar";

it.each([
  [undefined, null],
  [0, null],
  [-3, null],
  [1, "1"],
  [99, "99"],
  [100, "99+"],
  [4_321, "99+"],
])("formats %s as %s", (count, shown) => {
  expect(formatNavBadge(count)).toBe(shown);
});

it("is the only way the sidebar and the phone nav print a badge count", () => {
  for (const file of [
    "components/dashboard/CollapsibleSidebar.tsx",
    "components/dashboard/MobileNav.tsx",
  ]) {
    const source = readFileSync(join(process.cwd(), file), "utf8");
    expect(source).toContain("formatNavBadge(item.badge)");
    // The raw count is never interpolated.
    expect(source).not.toMatch(/\{item\.badge\}/);
  }
});
