/** @vitest-environment node */
import { expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { isPayoutEventName } from "../../app/api/webhooks/razorpay/signature";

const ROOT = path.resolve(__dirname, "../..");

// Dotted names only: the rail switch's `case "wallet_top_up":` is not an event.
function dispatchedEvents(source: string): string[] {
  return Array.from(
    source.matchAll(/case "([a-z_]+(?:\.[a-z_]+)+)":/g),
    (hit) => hit[1],
  );
}

// The fenced `text` blocks of checklist section 1.3, one event per line.
function subscriptionBlocks(checklist: string): string[][] {
  const start = checklist.indexOf("### 1.3");
  const end = checklist.indexOf("### 1.4");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const section = checklist.slice(start, end);
  return Array.from(section.matchAll(/```text\r?\n([\s\S]*?)```/g), (hit) =>
    hit[1]
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

const isPayoutEvent = (name: string) =>
  isPayoutEventName(JSON.stringify({ event: name }));

it("reads only dotted event names from the dispatcher", () => {
  expect(
    dispatchedEvents(
      'case "wallet_top_up":\n      case "payout.failed":\n      case "org_invoice":',
    ),
  ).toEqual(["payout.failed"]);
});

it("lists exactly the dispatched events in the dashboard subscription lists", () => {
  const events = dispatchedEvents(
    fs.readFileSync(
      path.join(ROOT, "app/api/webhooks/razorpay-dispatch.ts"),
      "utf8",
    ),
  );
  const blocks = subscriptionBlocks(
    fs.readFileSync(
      path.join(ROOT, "docs/finance/70-operations/07-go-live-checklist.md"),
      "utf8",
    ),
  );

  expect(blocks).toHaveLength(2);
  const [payments, razorpayX] = blocks;
  for (const block of blocks) {
    expect(new Set(block).size).toBe(block.length);
  }
  expect(new Set(payments)).toEqual(
    new Set(events.filter((name) => !isPayoutEvent(name))),
  );
  expect(new Set(razorpayX)).toEqual(new Set(events.filter(isPayoutEvent)));
});
