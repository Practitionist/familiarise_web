/** @vitest-environment node */

/** The activity log reads in words: every action a route can log has some, and each changed value is said plainly. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  ACTION_WORDS,
  actionWords,
  changesOf,
  recordKindWords,
} from "@/lib/backoffice/ops-log-words";

const ACTION = /"([a-zA-Z][\w-]*(?:\.[\w-]+)+)"/g;

/** Every action named in the code: `withOpsAction`'s second argument, and each `action:` of a logged row. */
function loggedActions(): string[] {
  const files = execFileSync(
    "git",
    [
      "grep",
      "-lE",
      "withOpsAction\\(|recordOpsAction|opsActionLog",
      "--",
      "app/api",
      "lib",
      "actions",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");
  const actions = new Set<string>();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const [call] of source.matchAll(
      /withOpsAction\(\s*"[\w.]+",[\s\S]{0,260}?\{/g,
    )) {
      const surface = /"[\w.]+"/.exec(call)?.[0] ?? "";
      for (const [, action] of call.replace(surface, "").matchAll(ACTION))
        actions.add(action);
    }
    for (const [, action] of source.matchAll(
      /\baction: "([a-zA-Z][\w-]*(?:\.[\w-]+)+)"/g,
    ))
      actions.add(action);
  }
  return [...actions].sort();
}

it("has words for every action a route logs", () => {
  const actions = loggedActions();
  // The scan still finds them: fewer would mean the pattern stopped matching.
  expect(actions.length).toBeGreaterThan(80);
  expect(actions.filter((action) => !(action in ACTION_WORDS))).toEqual([]);
});

it("never gives two actions the same words, so the filter's choices stay apart", () => {
  const words = Object.values(ACTION_WORDS);
  expect(words.filter((w, i) => words.indexOf(w) !== i)).toEqual([]);
});

describe("an action with no words of its own", () => {
  it("still reads as something", () => {
    expect(actionWords("payments.export")).toBe("Downloaded a list: payments");
    expect(actionWords("moderation.action.CONTENT_REMOVED")).toBe(
      "Acted on a report: content removed",
    );
    expect(actionWords("oldThing.wasDone")).toBe("Old thing was done");
    expect(recordKindWords("SomeRecord")).toBe("Some record");
  });
});

it("says each changed value plainly, with what it was", () => {
  expect(
    changesOf(
      { status: "PENDING", amountPaise: 100_000 },
      {
        status: "APPROVED",
        amountPaise: 100_000,
        heldAt: "2026-12-09T04:00:00.000Z",
        confirmed: true,
        note: "",
      },
    ),
  ).toEqual([
    { label: "Status", before: "Pending", after: "Approved" },
    { label: "Amount", before: "₹1,000", after: "₹1,000" },
    { label: "Held at", before: null, after: "9 Dec 2026, 9:30 am IST" },
    { label: "Confirmed", before: null, after: "yes" },
    { label: "Note", before: null, after: "nothing" },
  ]);
  expect(changesOf(null, undefined)).toEqual([]);
});
