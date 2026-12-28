/**
 * The homepage's live rows with a small catalogue: hidden under three, still
 * with no pause button under eight, moving from eight.
 */
import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { FeaturedExpertsSection } from "@/components/home/FeaturedExpertsSection";
import { TestimonialsSection } from "@/components/home/TestimonialsSection";
import { UpcomingSection } from "@/components/home/UpcomingSection";

const list = <T,>(count: number, item: (i: number) => T) =>
  Array.from({ length: count }, (_, i) => item(i));

const experts = (count: number) =>
  list(count, (i) => ({
    id: `e-${i}`,
    user: { name: `Expert ${i}`, image: null },
    headline: "Mentor",
    rating: null,
  }));
const reviews = (count: number) =>
  list(count, (i) => ({
    id: `r-${i}`,
    rating: 5,
    reviewDescription: `Quote ${i}.`,
    learnerProfile: null,
    expertProfile: null,
  }));
const programs = (count: number) =>
  list(count, (i) => ({
    id: `p-${i}`,
    type: i % 2 ? "webinar" : "class",
    href: `/explore/programs/${i}`,
    title: `Program ${i}`,
    subtitle: null,
    imageUrl: "/x.png",
    startsAt: "2027-01-04T13:30:00.000Z",
    pricePaise: 0,
    level: "BEGINNER",
    language: "English",
    sessions: 4,
    hours: 1,
    seats: 10,
    seatsLeft: 5,
    teacher: null,
  }));

const rows = {
  experts: (n: number) => (
    <FeaturedExpertsSection experts={experts(n) as never} />
  ),
  reviews: (n: number) => <TestimonialsSection reviews={reviews(n) as never} />,
};

it.each(["experts", "reviews"] as const)(
  "%s: hidden, still, then moving",
  (name) => {
    for (const count of [0, 2]) {
      const hidden = render(rows[name](count));
      expect(hidden.container).toBeEmptyDOMElement();
      hidden.unmount();
    }
    const still = render(rows[name](5));
    expect(still.container.querySelector("section")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /movement/ })).toBeNull();
    expect(still.container.querySelector("[inert]")).toBeNull();
    still.unmount();
    render(rows[name](10));
    expect(screen.getByRole("button", { name: /movement/ })).toBeTruthy();
  },
);

it("starting soon: hidden below three, filters only from six", () => {
  for (const count of [0, 2]) {
    const hidden = render(
      <UpcomingSection programs={programs(count) as never} />,
    );
    expect(hidden.container).toBeEmptyDOMElement();
    hidden.unmount();
  }
  const short = render(<UpcomingSection programs={programs(5) as never} />);
  expect(short.container.querySelectorAll("li")).toHaveLength(5);
  expect(screen.queryByRole("button", { name: "Weekends" })).toBeNull();
  short.unmount();
  render(<UpcomingSection programs={programs(10) as never} />);
  expect(screen.getByRole("button", { name: "Weekends" })).toBeTruthy();
});
