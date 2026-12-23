/**
 * @vitest-environment node
 */

/**
 * One rule names an account's state for the Users list, its status filter and
 * User 360: erased, banned, suspended, erasure pending, active, in that order.
 */

import { describe, expect, it } from "vitest";
import { accountStateWhere } from "@/lib/backoffice/account-state-where";
import {
  ACCOUNT_STATES,
  accountRoleWords,
  accountStatusBadge,
  accountStatusOf,
  type AccountStatusFacts,
} from "@/lib/backoffice/account-status";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";

const NOW = new Date("2026-12-10T06:30:00.000Z");
const LATER = new Date("2026-12-20T18:30:00.000Z");
const EARLIER = new Date("2026-12-01T00:00:00.000Z");

const facts = (over: Partial<AccountStatusFacts> = {}): AccountStatusFacts => ({
  banned: false,
  banExpires: null,
  erasedAt: null,
  erasurePending: false,
  ...over,
});

describe("accountStatusOf", () => {
  it("an account with nothing against it is active", () => {
    expect(accountStatusOf(facts(), NOW)).toEqual({
      state: "ACTIVE",
      until: null,
    });
  });

  it("a ban with an end still ahead is a suspension until that time", () => {
    expect(
      accountStatusOf(facts({ banned: true, banExpires: LATER }), NOW),
    ).toEqual({ state: "SUSPENDED", until: LATER.toISOString() });
  });

  it("a suspension whose end has passed no longer binds", () => {
    expect(
      accountStatusOf(facts({ banned: true, banExpires: EARLIER }), NOW).state,
    ).toBe("ACTIVE");
  });

  it("a ban with no end is banned", () => {
    expect(accountStatusOf(facts({ banned: true }), NOW).state).toBe("BANNED");
  });

  it("an open erasure request is erasure pending", () => {
    expect(accountStatusOf(facts({ erasurePending: true }), NOW).state).toBe(
      "ERASURE_PENDING",
    );
  });

  it("an erased account is erased", () => {
    expect(accountStatusOf(facts({ erasedAt: EARLIER }), NOW).state).toBe(
      "ERASED",
    );
  });

  it("erased wins over a ban, and a ban or suspension over a pending erasure", () => {
    expect(
      accountStatusOf(
        facts({ erasedAt: EARLIER, banned: true, erasurePending: true }),
        NOW,
      ).state,
    ).toBe("ERASED");
    expect(
      accountStatusOf(facts({ banned: true, erasurePending: true }), NOW).state,
    ).toBe("BANNED");
    expect(
      accountStatusOf(
        facts({ banned: true, banExpires: LATER, erasurePending: true }),
        NOW,
      ).state,
    ).toBe("SUSPENDED");
  });

  it("accepts the stored instants as ISO strings", () => {
    expect(
      accountStatusOf(
        facts({ banned: true, banExpires: LATER.toISOString() }),
        NOW,
      ).state,
    ).toBe("SUSPENDED");
  });
});

describe("accountStatusBadge", () => {
  it("names each state in words", () => {
    const label = (state: (typeof ACCOUNT_STATES)[number]) =>
      accountStatusBadge({ state, until: null }).label;
    expect(ACCOUNT_STATES.map(label)).toEqual([
      "Active",
      "Suspended",
      "Banned",
      "Erasure pending",
      "Erased",
    ]);
  });

  it("a suspension names the India day it ends", () => {
    // 18:30 UTC on the 20th is 00:00 on the 21st in India.
    expect(
      accountStatusBadge({ state: "SUSPENDED", until: LATER.toISOString() })
        .label,
    ).toMatch(/^Suspended until 21 Dec 2026$/);
  });
});

describe("accountStateWhere", () => {
  const banned = { banned: true, banExpires: null };
  const suspended = { banned: true, banExpires: { gt: NOW } };
  const erasurePending = { erasureRequests: { some: OPEN_ERASURE_WHERE } };

  it("filters each state by the same order the status is read in", () => {
    expect(accountStateWhere("ERASED", NOW)).toEqual({
      erasedAt: { not: null },
    });
    expect(accountStateWhere("BANNED", NOW)).toEqual({
      erasedAt: null,
      ...banned,
    });
    expect(accountStateWhere("SUSPENDED", NOW)).toEqual({
      erasedAt: null,
      ...suspended,
    });
    expect(accountStateWhere("ERASURE_PENDING", NOW)).toEqual({
      erasedAt: null,
      ...erasurePending,
      NOT: [banned, suspended],
    });
    expect(accountStateWhere("ACTIVE", NOW)).toEqual({
      erasedAt: null,
      NOT: [banned, suspended, erasurePending],
    });
  });
});

describe("accountRoleWords", () => {
  it("names each persona the account holds, from its profiles", () => {
    expect(
      accountRoleWords({
        role: "USER",
        expertProfileId: "ep-1",
        learnerProfileId: "lp-1",
      }),
    ).toEqual(["Expert", "Learner"]);
  });

  it("adds an operator or workspace role in words", () => {
    expect(accountRoleWords({ role: "STAFF" })).toEqual(["Staff"]);
    expect(
      accountRoleWords({ role: "ORG_OPERATOR", expertProfileId: "ep-1" }),
    ).toEqual(["Expert", "Organisation operator"]);
    expect(
      accountRoleWords({ role: "ADMIN", learnerProfileId: "lp-1" }),
    ).toEqual(["Learner", "Admin"]);
  });

  it("an account with no profile yet reads as its stored role, never the raw value", () => {
    expect(accountRoleWords({ role: "USER" })).toEqual(["User"]);
  });
});
