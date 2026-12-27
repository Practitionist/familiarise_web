/** The four steps' pictures: the black booking window alone stands on pink, and none has a caption. */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { HOW_IT_WORKS } from "@/components/home/data";
import { HowItWorksSection } from "@/components/home/HowItWorksSection";

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

it("puts pink behind the booking step only, on a phone and on a wide screen", () => {
  const { container } = render(<HowItWorksSection />);
  const phone = Array.from(container.querySelectorAll("ol > li")).map((step) =>
    step.lastElementChild?.classList.contains("bg-page-soft"),
  );
  expect(phone).toEqual([false, true, false, false]);

  const wide = container.querySelector(".sticky");
  const pink = HOW_IT_WORKS.map(({ title }) => {
    fireEvent.click(screen.getByRole("button", { name: title }));
    return wide?.classList.contains("bg-page-soft");
  });
  expect(pink).toEqual([false, true, false, false]);
});

it("captions no picture, and still describes the drawing of a call", () => {
  render(<HowItWorksSection />);
  expect(screen.queryByText("Illustration")).toBeNull();
  expect(screen.queryByText(/of 4/)).toBeNull();
  expect(
    screen.getAllByRole("img", { name: /A call in progress/ }).length,
  ).toBeGreaterThan(0);
});
