/**
 * The homepage's twelve features: the step nearest the middle of the screen is
 * shown while the section stays put, and choosing one goes to its step. With
 * the steps not laid out (a phone, a short screen) the list folds as before.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PLATFORM_FEATURES } from "@/components/home/data";
import { PlatformFeaturesSection } from "@/components/home/PlatformFeaturesSection";

const STEP = 300;
let scrolled = 0;
const into = vi.fn();

function screenIs({ wide, tall }: { wide: boolean; tall: boolean }) {
  window.matchMedia = () => ({ matches: wide }) as MediaQueryList;
  // Only the steps have this class; each is laid out one below the other when tall.
  const indexOf = (el: Element) =>
    el.className.includes("--step") && el.parentElement
      ? Array.from(el.parentElement.children).indexOf(el)
      : -1;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const i = tall ? indexOf(this) : -1;
      const top = i * STEP - scrolled;
      return (
        i < 0
          ? { top: 0, bottom: 0, height: 0 }
          : { top, bottom: top + STEP, height: STEP }
      ) as DOMRect;
    },
  );
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return tall && indexOf(this) >= 0 ? STEP : 0;
    },
  });
}
const shown = () =>
  screen
    .getAllByRole("button")
    .filter((button) => button.getAttribute("aria-expanded") === "true")
    .map((button) => button.id.replace("feature-", ""));
const feature = (i: number) =>
  screen.getByRole("button", { name: new RegExp(PLATFORM_FEATURES[i].title) });
async function scrollTo(step: number) {
  scrolled = step * STEP - window.innerHeight / 2 + STEP / 2;
  await act(async () => {
    fireEvent.scroll(window);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

beforeEach(() => {
  scrolled = 0;
  into.mockReset();
  Element.prototype.scrollIntoView = into;
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
});

it("shows the feature whose step is in the middle of the screen", async () => {
  screenIs({ wide: true, tall: true });
  render(<PlatformFeaturesSection />);
  expect(shown()).toEqual(["video"]);
  await scrollTo(3);
  expect(shown()).toEqual([PLATFORM_FEATURES[3].id]);
  await scrollTo(11);
  expect(shown()).toEqual([PLATFORM_FEATURES[11].id]);
});

it("goes to a feature's step when it is clicked or reached with an arrow key", () => {
  screenIs({ wide: true, tall: true });
  render(<PlatformFeaturesSection />);
  fireEvent.click(feature(5));
  expect(shown()).toEqual([PLATFORM_FEATURES[5].id]);
  expect(into).toHaveBeenLastCalledWith({
    block: "center",
    behavior: "instant",
  });
  fireEvent.keyDown(feature(5), { key: "ArrowDown" });
  expect(shown()).toEqual([PLATFORM_FEATURES[6].id]);
  expect(into).toHaveBeenCalledTimes(2);
});

it("leaves the choice alone on a phone, where a second tap folds it", async () => {
  screenIs({ wide: false, tall: false });
  render(<PlatformFeaturesSection />);
  fireEvent.click(feature(2));
  await scrollTo(9);
  expect(shown()).toEqual([PLATFORM_FEATURES[2].id]);
  fireEvent.click(feature(2));
  expect(shown()).toEqual([]);
});

it("does not scroll on a wide screen too short for the whole list", () => {
  screenIs({ wide: true, tall: false });
  render(<PlatformFeaturesSection />);
  fireEvent.click(feature(4));
  expect(shown()).toEqual([PLATFORM_FEATURES[4].id]);
  expect(into).not.toHaveBeenCalled();
});

it("hides every other feature from a wide screen's keyboard and readers, not just from sight", () => {
  screenIs({ wide: true, tall: true });
  const { container } = render(<PlatformFeaturesSection />);
  fireEvent.click(feature(4));
  const seen = Array.from(
    container.querySelectorAll("section[id^='panel-']"),
  ).filter((panel) => !panel.classList.contains("lg:invisible"));
  expect(seen.map((panel) => panel.id)).toEqual([
    `panel-${PLATFORM_FEATURES[4].id}`,
  ]);
});
