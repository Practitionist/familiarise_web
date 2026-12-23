/**
 * @vitest-environment node
 */

/**
 * #705 — anonymity has to hold in the PAYLOAD, not in the component.
 *
 * `isAnonymous` is a display choice, but stripping the name only where it is
 * rendered would still ship it over the wire — and the public review feed is
 * CDN-cached and readable by anyone with devtools. The reviewer's protection is
 * only real if the server never sends the name.
 */

import { describe, expect, it } from "vitest";
import {
  publicReviewerName,
  stripAnonymousReviewer,
  stripAnonymousReviewers,
} from "@/lib/data/review-privacy";

const named = {
  isAnonymous: false,
  rating: 5,
  // These two top-level scalars are the point of the fixture. Prisma returns
  // them on EVERY row unless a `select` leaves them out, and every public read
  // here uses a bare `include:` — so a fixture without them cannot catch a
  // strip that only nulls the nested relation.
  learnerProfileId: "consultee-profile-1",
  appointmentId: "appointment-1",
  // The weighting bucket. On a class or webinar it names the EVENT, which
  // narrows an anonymous author to that run's roster; on a 1:1 it is the
  // appointment id again under another name.
  ratingUnitId: "class:class-1",
  learnerProfile: {
    id: "consultee-profile-1",
    userId: "user-1",
    user: { name: "Priya S.", image: "https://x/y.png" },
  },
};
const anon = { ...named, isAnonymous: true };

describe("anonymous reviewers", () => {
  it("drops the whole profile, not just the name and avatar", () => {
    const out = stripAnonymousReviewer(anon);
    expect(out.learnerProfile).toBeNull();
  });

  it("does not leak a stable id that could re-identify the reviewer", () => {
    // The real hazard is CORRELATION, not the name. Review one expert under
    // your name and another anonymously, and a shared learnerProfile.id in
    // both public payloads joins the two and unmasks the anonymous one. An
    // opaque id stops being opaque the second time it appears.
    const serialised = JSON.stringify(stripAnonymousReviewer(anon));
    expect(serialised).not.toContain("consultee-profile-1");
    expect(serialised).not.toContain("user-1");
    expect(serialised).not.toContain("Priya");
    expect(serialised).not.toContain("y.png");
  });

  it("drops the appointment id, which identifies the reviewer to the consultant", () => {
    // Provenance is harmless to a stranger and decisive to the reviewed
    // consultant: they know their own appointment ids, so shipping this names
    // the reviewer to the exact party anonymity is kept from.
    expect(stripAnonymousReviewer(anon).appointmentId).toBeNull();
    expect(JSON.stringify(stripAnonymousReviewer(anon))).not.toContain(
      "appointment-1",
    );
  });

  it("strips the identifying scalars even when the relation was not included", () => {
    // A read that selects no `learnerProfile` still carries the FK. The old
    // guard short-circuited on the missing relation and shipped the row whole.
    const noRelation = {
      isAnonymous: true,
      rating: 4,
      learnerProfileId: "consultee-profile-1",
      appointmentId: "appointment-1",
    };
    const out = stripAnonymousReviewer(noRelation);
    expect(out.learnerProfileId).toBeNull();
    expect(out.appointmentId).toBeNull();
  });

  it("drops the rating unit, which names the event the reviewer attended", () => {
    // `class:<id>` / `webinar:<id>` narrows an anonymous reviewer to the roster
    // of one run, and a consultant knows which runs they taught. It rode
    // through the `...review` spread while its two siblings were nulled.
    expect(stripAnonymousReviewer(anon).ratingUnitId).toBeNull();
    expect(JSON.stringify(stripAnonymousReviewer(anon))).not.toContain(
      "class-1",
    );
  });

  it("leaves a named review completely untouched", () => {
    expect(stripAnonymousReviewer(named)).toEqual(named);
  });

  it("keeps everything that is not identifying", () => {
    // The rating still has to count and the review still has to render.
    expect(stripAnonymousReviewer(anon).rating).toBe(5);
    expect(stripAnonymousReviewer(anon).isAnonymous).toBe(true);
  });

  it("still names a NAMED reviewer \u2014 the strip is opt-in, not blanket", () => {
    const out = stripAnonymousReviewer(named);
    expect(JSON.stringify(out)).toContain("Priya S.");
  });

  it("does not mutate the row it was given", () => {
    const row = {
      ...anon,
      learnerProfile: { ...anon.learnerProfile },
    };
    stripAnonymousReviewer(row);
    expect(row.learnerProfile).not.toBeNull();
  });

  it("handles a review with no consultee profile at all", () => {
    const orphan = { isAnonymous: true, learnerProfile: null };
    expect(() => stripAnonymousReviewer(orphan)).not.toThrow();
  });

  it("strips a mixed list, one by one", () => {
    const out = stripAnonymousReviewers([named, anon]);
    expect(JSON.stringify(out[0])).toContain("Priya S.");
    expect(out[1].learnerProfile).toBeNull();
  });
});

describe("publicReviewerName", () => {
  it.each([
    ["Priya Sharma", "Priya S."],
    ["  priya   rani  sharma ", "priya S."],
    ["Priya", "Priya"],
    ["", ""],
    ["प्रिया शर्मा", "प्रिया श."],
    ["王", "王"],
    ["Ana 𝒵eta", "Ana 𝒵."],
  ])("shows %j as %j", (stored, shown) => {
    expect(publicReviewerName(stored)).toBe(shown);
  });
});
