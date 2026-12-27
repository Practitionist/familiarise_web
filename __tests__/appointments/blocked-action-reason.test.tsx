/** A greyed action in the row menu says why, on the screen and to a screen reader. */
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { RowOverflowMenu } from "../../components/appointments/RowOverflowMenu";

it("shows the reason under a disabled item", async () => {
  render(
    <RowOverflowMenu
      items={[
        {
          key: "retime",
          label: "Move",
          disabled: true,
          blockedBecause: "Starts in less than 24 hours. Cancel it instead.",
          onClick: vi.fn(),
        },
      ]}
    />,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
    key: "Enter",
  });
  const item = await screen.findByRole("menuitem", { name: /^Move/ });
  expect(item.getAttribute("aria-disabled")).toBe("true");
  expect(item.textContent).toContain("Starts in less than 24 hours.");
});
