/**
 * #1527 — the org Library's scope gate and query contract: Mine for any
 * ACTIVE or SUSPENDED member, Everyone only for an ACTIVE `operations.read`
 * role; unknown filter values drop instead of failing.
 */

import { describe, expect, it } from "vitest";
import {
  libraryScopeFor,
  parseLibraryQuery,
} from "@/lib/library/library-query";

describe("org Library query", () => {
  it("gates Everyone on an ACTIVE operations.read role", () => {
    const scope = (role: never, status: never, requested = "everyone") =>
      libraryScopeFor(requested, { role, status });
    expect(scope("MANAGER" as never, "ACTIVE" as never)).toBe("everyone");
    expect(scope("LEARNER" as never, "ACTIVE" as never)).toBeNull();
    expect(scope("BILLING_ADMIN" as never, "ACTIVE" as never)).toBeNull();
    expect(scope("OWNER" as never, "SUSPENDED" as never)).toBeNull();
    expect(scope("LEARNER" as never, "SUSPENDED" as never, "mine")).toBe(
      "mine",
    );
  });

  it("parses leniently, with a safe default sort and organise", () => {
    const sp = new URLSearchParams(
      "kind=WORKSHOP&from=2026-02-30x&source=mine&page=0&q=%20cv%20&sort=amount&organise=flat",
    );
    expect(parseLibraryQuery((k) => sp.get(k))).toEqual({
      q: "cv",
      kind: null,
      from: null,
      to: null,
      source: "mine",
      person: null,
      status: null,
      sort: "newest",
      organise: "appointment",
      page: 1,
    });
  });
});
