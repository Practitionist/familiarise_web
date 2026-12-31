// @vitest-environment node
/** Every price and group-size number on docs/stream/00-overview/03-rules-at-a-glance.md is the one the code uses. */
import { readFileSync } from "node:fs";
import type { PlanScreenShare } from "@prisma/client";
import { expect, it } from "vitest";

import {
  MIN_SEATS_ANSWER_HOURS,
  MIN_SEATS_ASK_HOURS,
  MIN_SEATS_DECIDE_HOURS,
} from "@/lib/booking/min-seats-rules";
import { LOWEST_MIN_SEATS } from "@/lib/events/capacity";
import {
  DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE,
  MAX_PACK_DISCOUNT_BPS,
} from "@/lib/payments/pricing/floors";
import {
  minPriceForClass,
  minPriceForSession,
  minPriceForWebinarSeat,
} from "@/lib/payments/pricing/price-bounds";

const rows = new Map(
  readFileSync("docs/stream/00-overview/03-rules-at-a-glance.md", "utf8")
    .split("\n")
    .filter((line) => /^\| [PG]\d+ /.test(line))
    .map((line) => {
      const cells = line.split("|").map((cell) => cell.trim());
      return [cells[1], cells.slice(3)] as const;
    }),
);
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

const session = (minutes: number) => {
  const at = (share: PlanScreenShare) =>
    rupees(minPriceForSession(minutes, share));
  expect(at("NONE")).toBe(at("P720"));
  return [at("P720"), at("P1080"), at("P1440")];
};
const group = (price: (share: PlanScreenShare) => number) => [
  `None ${rupees(price("NONE"))}, 720p ${rupees(price("P720"))}`,
  rupees(price("P1080")),
  rupees(price("P1440")),
];

it.each([
  ["P1", session(30)],
  ["P2", session(45)],
  ["P3", session(60)],
  ["P4", group((share) => minPriceForWebinarSeat(60, share))],
  ["P5", group((share) => minPriceForClass(60, 1, share))],
  ["P6", [`${100 - MAX_PACK_DISCOUNT_BPS / 100}% of P1 to P3`]],
  ["P7", [rupees(DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE)]],
  ["G1", [`${LOWEST_MIN_SEATS}, up to the event's places`]],
  ["G2", [`${MIN_SEATS_ASK_HOURS} hours`]],
  ["G3", [`${MIN_SEATS_DECIDE_HOURS} hours`]],
  ["G4", [`${MIN_SEATS_ANSWER_HOURS} hours`]],
])("%s states the code's number", (id, numbers) => {
  expect(rows.get(id)?.slice(0, numbers.length)).toEqual(numbers);
});
