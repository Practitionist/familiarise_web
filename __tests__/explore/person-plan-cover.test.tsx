/** The opening of a call or mentorship page, with and without the plan's picture. */
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { PlanOpening } from "@/app/explore/programs/plans/components/PersonPlanParts";

const show = (cover: string | null) =>
  render(
    <PlanOpening
      tag="1:1 consultation"
      title="Career call"
      cover={cover}
      expert={null}
      price={<p>₹1,000</p>}
      phonePrice={<p>₹1,000 on a phone</p>}
    />,
  ).container;

it("shows the plan's picture under its title, as decoration", () => {
  const picture = show("https://cdn.example/cover.webp").querySelector("img");
  expect(picture?.getAttribute("src")).toContain("cover.webp");
  expect(picture).toHaveAttribute("alt", "");
  expect(
    screen
      .getByRole("heading", { level: 1 })
      .compareDocumentPosition(picture as Node) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("leaves no empty frame when the expert uploaded none", () => {
  const container = show(null);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("[class*='aspect-']")).toBeNull();
});

it("shows the price and the action above the picture on a phone, and the card on a wide screen", () => {
  const container = show("https://cdn.example/cover.webp");
  const phone = screen.getByText("₹1,000 on a phone");
  expect(phone.parentElement).toHaveClass("lg:hidden");
  expect(screen.getByText("₹1,000").parentElement).toHaveClass(
    "hidden",
    "lg:block",
  );
  expect(
    phone.compareDocumentPosition(container.querySelector("img") as Node) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});
