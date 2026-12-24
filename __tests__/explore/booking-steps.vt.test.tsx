/**
 * The booking dialogs' progress list: every label renders in order, and only
 * the current step carries `aria-current="step"` as it moves.
 */

import { expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";

import { BookingSteps } from "@/components/booking/BookingSteps";

const STEPS = ["Date", "Time", "Review"];

const currentLabels = () =>
  within(screen.getByRole("list", { name: "Booking progress" }))
    .getAllByRole("listitem")
    .filter((item) => item.getAttribute("aria-current") === "step")
    .map((item) => item.textContent);

it("renders every step label in order", () => {
  render(<BookingSteps steps={STEPS} current={0} />);
  const items = within(
    screen.getByRole("list", { name: "Booking progress" }),
  ).getAllByRole("listitem");
  expect(items.map((item) => item.textContent)).toEqual([
    "1Date",
    "2Time",
    "3Review",
  ]);
});

it("moves aria-current with the current step, one step at a time", () => {
  const { rerender } = render(<BookingSteps steps={STEPS} current={0} />);
  expect(currentLabels()).toEqual(["1Date"]);
  rerender(<BookingSteps steps={STEPS} current={1} />);
  // A done step is ticked rather than numbered.
  expect(currentLabels()).toEqual(["2Time"]);
  rerender(<BookingSteps steps={STEPS} current={2} />);
  expect(currentLabels()).toEqual(["3Review"]);
});

it("moves focus to the list when the step changes, not on first render", () => {
  const { rerender } = render(<BookingSteps steps={STEPS} current={0} />);
  const list = screen.getByRole("list", { name: "Booking progress" });
  expect(list).not.toHaveFocus();
  rerender(<BookingSteps steps={STEPS} current={1} />);
  expect(list).toHaveFocus();
});
