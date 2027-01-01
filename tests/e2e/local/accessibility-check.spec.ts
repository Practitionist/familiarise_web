import { expectAccessible } from "../support/accessibility";
import { expect, test } from "../support/test";

/** A page whose one paragraph stays pale for two seconds, as text does while it fades in, beside a skeleton that pulses for ever. */
const pageWithText = (color: string) => `<!doctype html>
<html lang="en">
  <head>
    <title>Text that fades in</title>
    <style>
      @keyframes enter { from { opacity: 0.3 } }
      @keyframes pulse { 50% { opacity: 0.5 } }
      p { color: ${color}; background: #fff; animation: enter 2s steps(1) }
      div { height: 1rem; animation: pulse 1s infinite }
    </style>
  </head>
  <body><main><h1>Heading</h1><p>Some text</p><div></div></main></body>
</html>`;

test("the accessibility check judges text once it has faded in", async ({
  page,
}) => {
  await page.setContent(pageWithText("#52525b"));
  await expectAccessible(page);
});

test("the accessibility check still finds text that is too light", async ({
  page,
}) => {
  await page.setContent(pageWithText("#bbbbbb"));
  await expect(expectAccessible(page)).rejects.toThrow(/color-contrast/);
});
