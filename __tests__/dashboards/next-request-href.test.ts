/**
 * "Next request": the first booking after the one on screen, in the Requests
 * list's own order, that the expert must still answer. The page itself then
 * tries the other tab and the top of the list.
 */
import { describe, expect, it } from "vitest";
import { nextRequestHref } from "@/lib/dashboard/requests-inbox-state";

const row = (
  id: string,
  bucket: "answer-today" | "this-week" | "later" | "waiting-on-them",
  allocate: string | null = `/allocate/${id}`,
) => ({ id, bucket, hrefs: { detail: null, allocate } });

describe("nextRequestHref", () => {
  it("is the first row the expert must answer, in the list's order", () => {
    expect(
      nextRequestHref(
        [row("a", "answer-today"), row("b", "this-week")],
        "current",
      ),
    ).toBe("/allocate/a");
  });

  it("moves on to the row after the one on screen, and never back", () => {
    const rows = [
      row("a", "answer-today"),
      row("b", "later"),
      row("c", "later"),
    ];
    expect(nextRequestHref(rows, "a")).toBe("/allocate/b");
    expect(nextRequestHref(rows, "b")).toBe("/allocate/c");
    expect(nextRequestHref(rows, "c")).toBeNull();
  });

  it("skips the booking on screen", () => {
    expect(
      nextRequestHref(
        [row("current", "answer-today"), row("b", "later")],
        "current",
      ),
    ).toBe("/allocate/b");
  });

  it("skips a booking that waits on the learner, and one with no grid to open", () => {
    expect(
      nextRequestHref(
        [
          row("paying", "waiting-on-them"),
          row("trial", "answer-today", null),
          row("b", "this-week"),
        ],
        "current",
      ),
    ).toBe("/allocate/b");
  });

  it("is null when nothing else awaits the expert", () => {
    expect(
      nextRequestHref(
        [row("current", "answer-today"), row("paying", "waiting-on-them")],
        "current",
      ),
    ).toBeNull();
    expect(nextRequestHref([], "current")).toBeNull();
  });
});
