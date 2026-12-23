/**
 * @vitest-environment node
 */

/**
 * The struck-through earlier price: the lowest price in effect in the 30 days
 * before the latest reduction, shown for 30 days after it, only when the
 * current publication spans that whole window and neither price is free.
 */
import { expect, it } from "vitest";
import { struckPricePaise } from "../../lib/digital-products/sale-price";

const DAY = 86_400_000;
const T0 = Date.parse("2026-10-01T00:00:00Z");
const at = (days: number) => new Date(T0 + days * DAY);
const row = (days: number, pricePaise: number) => ({
  effectiveFrom: at(days),
  pricePaise,
});

/** Published on day 0 at ₹5,500, cut to ₹2,000 on day 31. */
const published = at(0);
const cut = [row(0, 550_000), row(31, 200_000)];
const struck = (
  changes: { effectiveFrom: Date; pricePaise: number }[],
  nowDays: number,
  overrides: { publishedAt?: Date | null; currentPricePaise?: number } = {},
) =>
  struckPricePaise({
    publishedAt:
      overrides.publishedAt === undefined ? published : overrides.publishedAt,
    currentPricePaise:
      overrides.currentPricePaise ?? changes[changes.length - 1].pricePaise,
    changes,
    now: at(nowDays),
  });

it("shows the earlier price from the day of the cut until 30 days after it", () => {
  expect(struck(cut, 31)).toBe(550_000);
  expect(struck(cut, 31 + 29)).toBe(550_000);
  expect(struck(cut, 31 + 30 - 1 / DAY)).toBe(550_000);
  expect(struck(cut, 31 + 30)).toBeNull();
});

it("shows nothing unless the publication spans the 30 days before the cut", () => {
  expect(struck([row(0, 550_000), row(30, 200_000)], 30)).toBe(550_000);
  expect(struck([row(0, 550_000), row(29, 200_000)], 29)).toBeNull();
  // Published for a minute at ₹5,500, then cut to ₹2,000.
  const minute = 1 / (24 * 60);
  expect(struck([row(0, 550_000), row(minute, 200_000)], minute)).toBeNull();
});

it("shows nothing unless the newest row is a reduction to the current price", () => {
  // Cut, then a rise: the newest row is not a reduction.
  expect(struck([...cut, row(40, 300_000)], 40)).toBeNull();
  // The product's price moved without a row: the newest row is not the current price.
  expect(struck(cut, 31, { currentPricePaise: 250_000 })).toBeNull();
  expect(struck([row(0, 550_000)], 31)).toBeNull();
  expect(struck([], 31, { currentPricePaise: 200_000 })).toBeNull();
  expect(struck(cut, 31, { publishedAt: null })).toBeNull();
});

it("strikes the lowest price in effect in the window, so a rise then a cut back shows nothing", () => {
  // ₹2,000 from day 0, raised to ₹5,500 on day 40, cut back to ₹2,000 on day 50.
  expect(
    struck([row(0, 200_000), row(40, 550_000), row(50, 200_000)], 50),
  ).toBeNull();
  // A second cut five days after the first strikes the first cut's price.
  expect(struck([...cut, row(36, 150_000)], 36)).toBe(200_000);
  // The price in effect when the window opens counts too: ₹3,000 from day 10, ₹6,000 from day 35.
  expect(
    struck(
      [row(0, 550_000), row(10, 300_000), row(35, 600_000), row(50, 400_000)],
      50,
    ),
  ).toBeNull();
  expect(
    struck(
      [row(0, 550_000), row(10, 500_000), row(35, 600_000), row(50, 400_000)],
      50,
    ),
  ).toBe(500_000);
});

it("shows nothing when either price is free", () => {
  expect(struck([row(0, 550_000), row(31, 0)], 31)).toBeNull();
  expect(
    struck([row(0, 0), row(15, 550_000), row(40, 200_000)], 40),
  ).toBeNull();
});

it("ignores rows from an earlier publication", () => {
  const republished = at(100);
  // ₹9,000 in an earlier publication; republished on day 100 with no row of its own here.
  expect(
    struck([row(0, 900_000), row(131, 200_000)], 131, {
      publishedAt: republished,
    }),
  ).toBeNull();
  expect(
    struck([row(0, 900_000), row(100, 550_000), row(131, 200_000)], 131, {
      publishedAt: republished,
    }),
  ).toBe(550_000);
});

it("shows nothing when the loaded rows all fall inside the window", () => {
  // 50 rows from day 31, falling ₹10 at a time; the publication row was not loaded.
  const inside = Array.from({ length: 50 }, (_, i) =>
    row(31 + i / 2, 600_000 - i * 1_000),
  );
  const last = 31 + 49 / 2;
  expect(struck(inside, last)).toBeNull();
  expect(struck([row(0, 700_000), ...inside], last)).toBe(552_000);
});

it("strikes nothing until a product published before price history has 30 days of recorded prices", () => {
  // Published on day 0, nothing recorded; ₹900 first seen at the edit on day 60 that cuts it to ₹700.
  const firstSeen = 60 - 1 / DAY;
  const legacy = [row(firstSeen, 90_000), row(60, 70_000)];
  expect(struck(legacy, 60)).toBeNull();
  // 31 days later a cut to ₹600 strikes ₹700, the lowest recorded price of its window.
  expect(struck([...legacy, row(91, 60_000)], 91)).toBe(70_000);
});
