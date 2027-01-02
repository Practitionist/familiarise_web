/**
 * @vitest-environment node
 */

/**
 * A Backlog queue's "How to fix" opens a section that exists: each link's
 * anchor is a heading of the money runbooks.
 */
import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockEmpty = vi.hoisted(() => ({
  findMany: async () => [],
  count: async () => 0,
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    { get: (_t, prop) => (prop === "$queryRaw" ? async () => [] : mockEmpty) },
  ),
}));

import { readNeedsAttention } from "@/lib/backoffice/needs-attention";

const RUNBOOKS = "docs/finance/70-operations/05-money-runbooks.md";

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces to hyphens. */
const anchorOf = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .trim()
    .replace(/ /g, "-");

it("links each queue's How to fix to a heading the runbooks have", async () => {
  const anchors = new Set(
    readFileSync(join(process.cwd(), RUNBOOKS), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("## "))
      .map((line) => anchorOf(line.slice(3))),
  );
  const queues = await readNeedsAttention(new Date("2026-12-09T00:00:00Z"));
  const linked = queues.filter((queue) => queue.runbookUrl !== null);
  expect(linked.map((queue) => queue.key)).toEqual([
    "refundsOwed",
    "parkedCaptures",
    "uncreditedTopUps",
    "stuckAutoRefunds",
    "partlyReturned",
    "slowRefunds",
    "payoutsStuck",
    "dunningNotices",
  ]);
  for (const queue of linked) {
    const [file, anchor] = (queue.runbookUrl ?? "").split("#");
    expect(file.endsWith(`/blob/dev/${RUNBOOKS}`)).toBe(true);
    expect({ key: queue.key, known: anchors.has(anchor) }).toEqual({
      key: queue.key,
      known: true,
    });
  }
});
