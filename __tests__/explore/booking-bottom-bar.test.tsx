/**
 * The phone and tablet bottom bar: it names the selected plan and its price,
 * hides while the booking panel or the site footer is on screen, scrolls to
 * the panel and focuses its chosen plan on a press, and is absent without a plan.
 */

import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({ formatBuyerPrice: (paise: number) => `₹${paise}` }),
}));

import { BookingBottomBar } from "@/app/explore/experts/[expertId]/components/BookingBottomBar";

type Entry = { target: Element; isIntersecting: boolean };
let fire: (entries: Entry[]) => void;
const observed: Element[] = [];

class FakeObserver {
  constructor(callback: (entries: Entry[]) => void) {
    fire = (entries) => callback(entries);
  }
  observe(el: Element) {
    observed.push(el);
  }
  unobserve() {}
  disconnect() {}
}

let panel: HTMLElement;
let footer: HTMLElement;

beforeAll(() => {
  globalThis.IntersectionObserver =
    FakeObserver as unknown as typeof IntersectionObserver;
});

beforeEach(() => {
  observed.length = 0;
  panel = document.createElement("div");
  panel.id = "booking-card";
  panel.scrollIntoView = vi.fn();
  panel.innerHTML = `
    <h2 id="booking-panel-heading" tabindex="-1">Book a session</h2>
    <button role="radio" aria-checked="false">Quick call</button>
    <button role="radio" aria-checked="true">Deep dive</button>`;
  footer = document.createElement("footer");
  document.body.append(panel, footer);
});

afterEach(() => {
  panel.remove();
  footer.remove();
});

const PLAN = { title: "Deep dive", pricePaise: 2000 };
const bookButton = () => screen.queryByRole("button", { name: "See times" });

it("names the selected plan and its price", () => {
  render(<BookingBottomBar plan={PLAN} />);
  expect(bookButton()).toBeInTheDocument();
  expect(screen.getByTitle("Deep dive")).toHaveTextContent("Deep dive");
  expect(screen.getByText("₹2000")).toBeInTheDocument();
});

it("is never shown from lg up", () => {
  const { container } = render(<BookingBottomBar plan={PLAN} />);
  expect(container.firstElementChild).toHaveClass("lg:hidden", "fixed");
  expect(container.firstElementChild?.className).toContain(
    "pb-[env(safe-area-inset-bottom)]",
  );
});

it("hides while the booking panel is in view, and comes back after", () => {
  render(<BookingBottomBar plan={PLAN} />);
  expect(observed).toEqual([panel, footer]);
  act(() => fire([{ target: panel, isIntersecting: true }]));
  expect(bookButton()).toBeNull();
  act(() => fire([{ target: panel, isIntersecting: false }]));
  expect(bookButton()).toBeInTheDocument();
});

it("hides while the site footer is in view, so it covers nothing there", () => {
  render(<BookingBottomBar plan={PLAN} />);
  act(() => fire([{ target: footer, isIntersecting: true }]));
  expect(bookButton()).toBeNull();
});

it("The button scrolls to the panel and focuses its chosen plan", () => {
  render(<BookingBottomBar plan={PLAN} />);
  fireEvent.click(bookButton() as HTMLElement);
  expect(panel.scrollIntoView).toHaveBeenCalledWith({
    behavior: "smooth",
    block: "start",
  });
  expect(document.activeElement).toHaveTextContent("Deep dive");
  expect(document.activeElement).toHaveAttribute("role", "radio");
});

it("Book focuses the panel heading when there is no picker", () => {
  panel.querySelectorAll('[role="radio"]').forEach((el) => el.remove());
  render(<BookingBottomBar plan={PLAN} />);
  fireEvent.click(bookButton() as HTMLElement);
  expect(document.activeElement).toHaveAttribute("id", "booking-panel-heading");
});

it("is not rendered for an expert with no 1:1 plan", () => {
  const { container } = render(<BookingBottomBar plan={null} />);
  expect(container).toBeEmptyDOMElement();
  expect(observed).toHaveLength(0);
});
