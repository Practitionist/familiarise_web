/**
 * @vitest-environment node
 */

/**
 * #1300 — what a PUBLIC review read is allowed to contain.
 *
 * The reads used a bare top-level `include:`, which on a root model returns every
 * scalar, and the nested `learnerProfile` had the same shape — so a named
 * reviewer's `aboutMe`, `goals`, `careerStage`, `skillsToDevelop`,
 * `budgetPreference` and `billingStateCode` were serialised into the landing
 * page's RSC payload. 124 of 142 consultee profiles have `goals` filled in.
 *
 * The failure mode this pins is not that leak, which is fixed, but the NEXT one:
 * with a bare include, every column added to `ConsultantReview` becomes public by
 * default. A staff-only exclusion column was added in the same change that added
 * this test. So the assertion is a DENYLIST — a named column may not appear in
 * the public projection — because an allowlist test that merely lists what is
 * there passes the day someone adds a field to both.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  publicReviewSelect,
  sanitisePublicReview,
} from "@/lib/data/review-public";
import { engagementPayment } from "../fixtures/review-engagement";

/**
 * Columns that must never reach a public surface, and why.
 *
 * Each of these is either staff moderation material or an identifier that is
 * useful only for correlating a person across rows.
 */
const MUST_NOT_BE_PUBLIC = [
  "removedBy",
  "replyRemovedBy",
  // The reviewer's own cause claim: an input to moderation, not a public label.
  "ratingCause",
  // Edit-trail bookkeeping. `editedAt` IS public — the fact of an edit — but the
  // version number is internal.
  "revisionNo",
  // The session clock, used for recency weighting. Publishing it dates the
  // engagement more precisely than the review's own timestamp does.
  "ratedOccurrenceAt",
  // Moderation tombstone. Public reads filter on it in the WHERE instead, so it
  // never needs to be selected to be honoured.
  "deletedAt",
  // Moves when the CONSULTANT replies, so it cannot be read as "the review
  // changed" — that is exactly the confusion `editedAt` exists to remove.
  "updatedAt",
  // An enumerable id for the reviewer. Nothing renders it, and its only use is
  // joining an anonymous review to a named one by the same person.
  "learnerProfileId",
] as const;

describe("the public review projection", () => {
  it.each(MUST_NOT_BE_PUBLIC)("does not select %s", (column) => {
    expect(Object.keys(publicReviewSelect)).not.toContain(column);
  });

  it("does not select the reviewer's profile row or photo, only their name, erasure mark and the payments the engagement tag reads", () => {
    // The reviewer's career goals live on the LearnerProfile row; a public card shows no reviewer photo.
    const consultee = publicReviewSelect.learnerProfile.select;
    expect(Object.keys(consultee)).toEqual(["user"]);
    expect(Object.keys(consultee.user.select).sort()).toEqual([
      "erasedAt",
      "name",
      "payments",
    ]);
  });

  it("selects the fact of an edit, because BIS asks for edits to be indicated", () => {
    expect(publicReviewSelect.editedAt).toBe(true);
  });
});

describe("sanitisePublicReview", () => {
  const base = {
    isAnonymous: false,
    rating: 5,
    learnerProfileId: "cp-1",
    expertProfileId: "ep-1",
    appointmentId: "appt-1",
    ratingUnitId: "class:c-1",
    excludedFromAggregateAt: null as Date | null,
    replyBody: "Thanks — glad it helped.",
    repliedAt: new Date("2026-09-01T00:00:00Z"),
    replyDeletedAt: null as Date | null,
    track: "ONE_TO_ONE" as const,
    appointment: {
      payments: [engagementPayment("appt-1", 100_000)],
    },
    learnerProfile: {
      user: { name: "Priya Sharma", erasedAt: null, payments: [] },
    },
  };

  it("replaces the engagement's payments with its tag and never ships payment data", () => {
    const paid = sanitisePublicReview(base);
    expect(paid.engagement).toBeNull();
    expect(paid.learnerProfile).toEqual({ user: { name: "Priya S." } });
    expect("appointment" in paid).toBe(false);

    const free = sanitisePublicReview({
      ...base,
      appointment: { payments: [] },
    });
    expect(free.engagement).toBe("FREE");
    const anonymous = sanitisePublicReview({
      ...base,
      isAnonymous: true,
      appointment: { payments: [] },
    });
    // The expert knows which of their bookings were free or refunded, so a tag would name the author.
    expect(anonymous.engagement).toBeNull();
    expect(JSON.stringify([paid, free, anonymous])).not.toMatch(
      /amountPaise|payments/,
    );
  });

  it("keeps a live reply and strips excludedFromAggregateAt while projecting notCounted", () => {
    const out = sanitisePublicReview(base);
    expect(out.replyBody).toBe("Thanks — glad it helped.");
    expect(out.repliedAt).not.toBeNull();
    expect(out.notCounted).toBe(false);
    expect("excludedFromAggregateAt" in out).toBe(false);

    const excluded = sanitisePublicReview({
      ...base,
      excludedFromAggregateAt: new Date("2026-09-03T00:00:00Z"),
    });
    expect(excluded.notCounted).toBe(true);
    expect("excludedFromAggregateAt" in excluded).toBe(false);
  });

  it("drops a reply staff removed, and does not ship the tombstone", () => {
    const out = sanitisePublicReview({
      ...base,
      replyDeletedAt: new Date("2026-09-02T00:00:00Z"),
    });
    expect(out.replyBody).toBeNull();
    expect(out.repliedAt).toBeNull();
    expect("replyDeletedAt" in out).toBe(false);
  });

  it("ships a named reviewer as first name and last initial, with no photo, anywhere in the payload", () => {
    const payload = JSON.stringify(
      sanitisePublicReview({
        ...base,
        learnerProfile: {
          user: {
            name: "Priya Sharma",
            image: "https://cdn.example/priya.png",
            erasedAt: null,
            payments: [],
          },
        },
      }),
    );
    expect(payload).toContain('"name":"Priya S."');
    expect(payload).not.toContain("Sharma");
    expect(payload).not.toMatch(/image|priya\.png/);
  });

  it("shows an erased reviewer as Deleted user", () => {
    const erased = {
      learnerProfile: {
        user: {
          name: "Erased User 1a2b3c",
          erasedAt: new Date(),
          payments: [],
        },
      },
    };
    const out = sanitisePublicReview({ ...base, ...erased });
    expect(out.learnerProfile).toEqual({ user: { name: "Deleted user" } });
    // An erased author's review marked anonymous is simply anonymous.
    const anonymous = sanitisePublicReview({
      ...base,
      ...erased,
      isAnonymous: true,
    });
    expect(anonymous.learnerProfile).toBeNull();
  });

  it("still strips the anonymous reviewer, reply or no reply", () => {
    const out = sanitisePublicReview({ ...base, isAnonymous: true });
    expect(out.learnerProfile).toBeNull();
    expect(out.appointmentId).toBeNull();
    expect(out.ratingUnitId).toBeNull();
    expect(out.replyBody).toBe("Thanks — glad it helped.");
  });
});

/**
 * The CALL SITES, not only the helper.
 *
 * The leak survived a change that swapped the sanitiser in all three public review
 * loaders, because the projection is what leaks and the projection is at the call
 * site. A pin on `publicReviewSelect` alone cannot see that, and the three loaders
 * had gone on returning every review scalar and the reviewer's whole
 * LearnerProfile row.
 *
 * Globbed over `lib/data/` rather than listing the three files: a fourth public
 * review loader is the same defect, and naming paths would let it ship untested and
 * would break on a pure move.
 */
const DATA_DIR = path.join(process.cwd(), "lib", "data");

/** The argument object of every `expertReview.findMany(...)` in a file, by
 *  balancing parentheses from the call — a regex cannot match a nested object. */
function reviewReadArgs(source: string): string[] {
  const out: string[] = [];
  const needle = "expertReview.findMany(";
  let from = 0;
  for (;;) {
    const start = source.indexOf(needle, from);
    if (start === -1) return out;
    let depth = 0;
    let i = start + needle.length - 1;
    for (; i < source.length; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")" && --depth === 0) break;
    }
    // Comments stripped: the prose explaining why a bare `include` was wrong must
    // not read as one.
    out.push(source.slice(start, i).replace(/\/\/[^\n]*/g, ""));
    from = i;
  }
}

describe("every public review read in lib/data", () => {
  const files = fs
    .readdirSync(DATA_DIR)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({
      f,
      source: fs.readFileSync(path.join(DATA_DIR, f), "utf8"),
    }))
    .flatMap(({ f, source }) =>
      reviewReadArgs(source).map((args, n) => ({
        where: `${f} #${n + 1}`,
        args,
      })),
    );

  it("finds the loaders it is supposed to be guarding", () => {
    // If this drops to zero the suite below is vacuously green, which is the one
    // way a source-derived pin fails silently.
    expect(files.length).toBeGreaterThanOrEqual(3);
  });

  it.each(files)("$where projects through the allowlist", ({ args }) => {
    expect(args).toContain("select: publicReviewSelect");
  });

  it.each(files)("$where does not use a bare include", ({ args }) => {
    // A top-level `include` on a root model returns every scalar, and every column
    // added to ConsultantReview afterwards becomes public by default.
    expect(args).not.toMatch(/\binclude:/);
  });
});
