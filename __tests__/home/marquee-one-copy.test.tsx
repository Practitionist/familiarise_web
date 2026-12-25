/**
 * The homepage's moving rows draw their cards twice for the loop. Only one copy
 * is in the accessibility tree and the tab order, and one button stops them.
 */
import { expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { FeaturedExpertsSection } from "@/components/home/FeaturedExpertsSection";
import { TestimonialsSection } from "@/components/home/TestimonialsSection";

const names = Array.from({ length: 8 }, (_, i) => `Person ${i}`);
const experts = names.map((name) => ({
  id: `cp-${name.slice(-1)}`,
  user: { name, image: null },
  headline: "Mentor",
  rating: null,
}));
const reviews = Array.from({ length: 16 }, (_, i) => ({
  id: `r-${i}`,
  rating: 5,
  reviewDescription: `Quote number ${i}.`,
  learnerProfile: { user: { name: "Learner" } },
  expertProfile: { user: { name: "Asha" } },
}));

const inert = (node: Element) => node.closest("[inert]") !== null;

it("offers each expert's profile once to keyboard and screen reader users", () => {
  const { container } = render(
    <FeaturedExpertsSection experts={experts as never} />,
  );
  const profiles = [...container.querySelectorAll('a[href*="/experts/"]')];
  expect(profiles).toHaveLength(16);
  expect(
    profiles.filter((a) => !inert(a)).map((a) => a.getAttribute("href")),
  ).toEqual(experts.map((e) => `/explore/experts/${e.id}`));
  expect(
    screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
  ).toEqual(names);
});

it("reads each review once across both rows", () => {
  const { container } = render(
    <TestimonialsSection reviews={reviews as never} />,
  );
  expect(container.querySelectorAll("blockquote")).toHaveLength(32);
  expect(
    [...container.querySelectorAll("blockquote")].filter((q) => !inert(q)),
  ).toHaveLength(16);
});

it("one button pauses and restarts the motion", () => {
  const { container } = render(
    <FeaturedExpertsSection experts={experts as never} />,
  );
  const track = container.querySelector<HTMLElement>(".animate-marquee");
  const paused = () => track?.style.animationPlayState === "paused";
  expect(paused()).toBe(false);
  fireEvent.click(
    screen.getByRole("button", { name: "Pause movement of the experts" }),
  );
  expect(paused()).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: "Play movement of the experts" }),
  );
  expect(paused()).toBe(false);
});
