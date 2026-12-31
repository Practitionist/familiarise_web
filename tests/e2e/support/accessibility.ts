import type { Page } from "@playwright/test";
import axe from "axe-core";

import { expect } from "./test";

/** Text that is still fading in has no contrast to judge; a loop such as a skeleton's pulse never ends. */
async function entrancesEnd(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        ({ effect, playState }) =>
          playState !== "running" ||
          effect?.getComputedTiming().endTime === Infinity,
      ),
  );
}

/** The settled page meets WCAG 2.2 A and AA, as far as axe can tell: names, contrast, structure. */
export async function expectAccessible(page: Page): Promise<void> {
  await entrancesEnd(page);
  await page.evaluate(axe.source);
  const found = await page.evaluate(async () => {
    const { violations } = await window.axe.run(document, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
    });
    return violations.flatMap(({ id, help, nodes }) =>
      nodes.map(({ target }) => `${id} (${help}): ${target.join(" ")}`),
    );
  });
  expect(found).toEqual([]);
}

declare global {
  interface Window {
    axe: typeof axe;
  }
}
