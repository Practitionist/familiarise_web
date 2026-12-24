/**
 * The homepage's moving rows draw their cards twice for the loop. Only one copy
 * is in the accessibility tree and the tab order, and one button stops them.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { FeaturedExpertsSection } from "@/components/home/FeaturedExpertsSection";
import { TestimonialsSection } from "@/components/home/TestimonialsSection";

const experts = ["Asha", "Bela", "Chitra"].map((name) => ({
  id: `cp-${name}`,
  user: { name, image: null },
  headline: "Mentor",
  rating: null,
  experience: "5 years",
  tags: [],
}));
const reviews = ["Great", "Useful"].map((reviewDescription, i) => ({
  id: `r-${i}`,
  rating: 5,
  reviewDescription,
  learnerProfile: { user: { name: "Learner" } },
  expertProfile: { user: { name: "Asha" } },
}));

beforeAll(() => {
  // framer-motion's `whileInView`; jsdom has no layout to observe.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

const inert = (node: Element) => node.closest("[inert]") !== null;

it("offers each expert's profile once to keyboard and screen reader users", () => {
  const { container } = render(
    <FeaturedExpertsSection experts={experts as never} isLoading={false} />,
  );
  const profiles = [...container.querySelectorAll('a[href*="/experts/"]')];
  expect(profiles).toHaveLength(6);
  expect(
    profiles.filter((a) => !inert(a)).map((a) => a.getAttribute("href")),
  ).toEqual(experts.map((e) => `/explore/experts/${e.id}`));
  expect(
    screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
  ).toEqual(["Asha", "Bela", "Chitra"]);
});

it("reads each review once although two rows show them", () => {
  const { container } = render(
    <TestimonialsSection reviews={reviews as never} isLoading={false} />,
  );
  const quotes = [...container.querySelectorAll("p")].filter((p) =>
    p.textContent?.includes("Great"),
  );
  expect(quotes).toHaveLength(4);
  expect(quotes.filter((p) => !p.closest("[aria-hidden]"))).toHaveLength(1);
});

it("one button pauses and restarts the motion", () => {
  const { container } = render(
    <FeaturedExpertsSection experts={experts as never} isLoading={false} />,
  );
  const track = container.querySelector<HTMLElement>(".animate-marquee");
  const paused = () => track?.style.animationPlayState === "paused";
  expect(paused()).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Pause experts" }));
  expect(paused()).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Play experts" }));
  expect(paused()).toBe(false);
});
