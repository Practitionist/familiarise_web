/**
 * The booking panel's sticky offset: under the in-page tabs when it fits,
 * else with its bottom held on screen so the last button stays visible; and
 * no offset at all below xl.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as React from "react";
import { act, render, screen } from "@testing-library/react";

import {
  stickyPanelTop,
  useStickyPanelTop,
} from "@/app/explore/experts/[expertId]/hooks/useStickyPanelTop";

describe("stickyPanelTop", () => {
  it("pins at 96 px when the panel fits under it", () => {
    expect(stickyPanelTop(500, 900)).toBe(96);
    // Exactly fits: 588 + 96 + 16 = 700.
    expect(stickyPanelTop(588, 700)).toBe(96);
  });

  it("holds the bottom 16 px above the screen's edge when the panel is too tall", () => {
    expect(stickyPanelTop(589, 700)).toBe(700 - 589 - 16);
    expect(stickyPanelTop(900, 700)).toBe(-216);
  });

  it("uses the given top when one is passed", () => {
    expect(stickyPanelTop(500, 900, 142)).toBe(142);
    expect(stickyPanelTop(800, 900, 142)).toBe(84);
  });
});

let wide = true;
let resize: () => void = () => undefined;
class FakeResizeObserver {
  constructor(callback: () => void) {
    resize = callback;
  }
  observe() {}
  disconnect() {}
}

function Panel({ height }: Readonly<{ height: number }>) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const top = useStickyPanelTop(ref);
  return (
    <div
      ref={(node) => {
        ref.current = node;
        if (node)
          Object.defineProperty(node, "offsetHeight", {
            value: height,
            configurable: true,
          });
      }}
      data-testid="panel"
      data-top={top === undefined ? "none" : String(top)}
    />
  );
}

beforeAll(() => {
  globalThis.ResizeObserver =
    FakeResizeObserver as unknown as typeof ResizeObserver;
  window.matchMedia = (query: string) =>
    ({
      matches: wide && query === "(min-width: 1280px)",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }) as unknown as MediaQueryList;
});

beforeEach(() => {
  wide = true;
  Object.defineProperty(window, "innerHeight", {
    value: 700,
    configurable: true,
  });
});

afterEach(() => {
  document.body.innerHTML = "";
});

const topOf = () => screen.getByTestId("panel").getAttribute("data-top");

it("pins a panel that fits at 96 px from xl up", () => {
  render(<Panel height={400} />);
  expect(topOf()).toBe("96");
});

it("holds a tall panel's bottom on screen", () => {
  render(<Panel height={900} />);
  expect(topOf()).toBe(String(700 - 900 - 16));
});

it("clears the stuck in-page tabs", () => {
  const tabs = document.createElement("nav");
  tabs.setAttribute("aria-label", "Profile sections");
  tabs.style.top = "80px";
  Object.defineProperty(tabs, "offsetHeight", { value: 46 });
  document.body.appendChild(tabs);
  render(<Panel height={400} />);
  expect(topOf()).toBe(String(80 + 46 + 16));
});

it("follows the viewport's height", () => {
  render(<Panel height={600} />);
  expect(topOf()).toBe(String(700 - 600 - 16));
  act(() => {
    Object.defineProperty(window, "innerHeight", {
      value: 900,
      configurable: true,
    });
    window.dispatchEvent(new Event("resize"));
  });
  expect(topOf()).toBe("96");
  // A panel resize is read too.
  act(() => resize());
  expect(topOf()).toBe("96");
});

it("sets no offset below xl", () => {
  wide = false;
  render(<Panel height={400} />);
  expect(topOf()).toBe("none");
});
