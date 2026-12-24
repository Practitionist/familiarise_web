// Photographs pages at 1920, 1440 and 390 px and reports sideways overflow, broken pictures and page errors.
// node page-shots.cjs <base address> <output folder> <path> [path...]
const { mkdirSync } = require("node:fs");
const { join } = require("node:path");
const { chromium } = require("playwright");

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [390, 844],
];

async function shoot(browser, base, out, path, [width, height]) {
  const context = await browser.newContext({
    viewport: { width, height },
    reducedMotion: "reduce",
    locale: "en-IN",
    timezoneId: "Asia/Kolkata",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message.slice(0, 140)));
  const response = await page.goto(new URL(path, base).href, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForTimeout(2500);
  const consent = page.getByRole("button", { name: /^Reject all$/ });
  if (await consent.count()) await consent.first().click();
  // Scrolling loads lazy pictures and lists before the full-page picture.
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 800) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(1000);
  const { overflow, broken } = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    broken: [...document.images].filter((i) => i.complete && !i.naturalWidth)
      .length,
  }));
  const name = path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
  const file = join(out, `${name || "home"}-${width}.png`);
  await page.screenshot({ path: file, fullPage: true });
  await context.close();
  const bad =
    !response?.ok() || overflow > 0 || broken > 0 || errors.length > 0;
  console.log(
    `${bad ? "CHECK" : "ok"} ${path} ${width}px status ${response?.status()} overflow ${overflow} broken ${broken} ${errors.join(" | ")} ${file}`,
  );
  return bad;
}

async function main() {
  const [base, out, ...paths] = process.argv.slice(2);
  if (!base || !out || paths.length === 0) {
    throw new Error("usage: page-shots.cjs <base address> <folder> <path>...");
  }
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const jobs = paths.flatMap((path) =>
    SIZES.map((size) => shoot(browser, base, out, path, size)),
  );
  const results = await Promise.allSettled(jobs);
  await browser.close();
  for (const result of results) {
    if (result.status === "rejected") console.log(`FAILED ${result.reason}`);
  }
  if (results.some((r) => r.status === "rejected" || r.value)) {
    process.exitCode = 1;
  }
}

main();
