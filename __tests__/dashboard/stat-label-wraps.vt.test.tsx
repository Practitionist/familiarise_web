/**
 * @vitest-environment jsdom
 */

/**
 * A KPI tile's label wraps onto a second line in a narrow tile; it is never cut
 * short with an ellipsis.
 */

import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AlarmClock } from "lucide-react";

import { Stat } from "@/components/dashboard/Stat";

it("lets a long label wrap instead of truncating it", () => {
  render(
    <Stat
      label="Support deadlines"
      value={5}
      hint="Near or past a deadline"
      href="/dashboard/admin/support?view=sla-at-risk"
      icon={AlarmClock}
    />,
  );
  const label = screen.getByText("Support deadlines");
  expect(label).not.toHaveClass("truncate");
  expect(label).toHaveClass("break-words", "min-w-0");
  // The whole tile is still one link, with the count and the hint under the label.
  expect(screen.getByRole("link").textContent).toBe(
    "Support deadlines5Near or past a deadline",
  );
});
