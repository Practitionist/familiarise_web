/**
 * The "needs you now" queue is the one part of the home-page rework with real
 * logic in it, so it lives in a pure module and is pinned here. The bar it
 * encodes: an item appears only when the user is the one blocking something
 * and there is a single obvious next click.
 */

import { describe, expect, it } from "vitest";
import {
  deriveExpertActionItems,
  deriveLearnerActionItems,
  imminentSessionItem,
} from "@/lib/dashboard/action-items";

const EXPERT_BASE = "/dashboard/expert/c1";
const LEARNER_BASE = "/dashboard/learner/e1";

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);

describe("imminentSessionItem", () => {
  it("surfaces nothing when the next session is beyond the hour", () => {
    expect(
      imminentSessionItem([{ startsAt: inMinutes(90), title: "Later" }], "/x"),
    ).toBeNull();
  });

  it("warns about a session inside the hour", () => {
    const item = imminentSessionItem(
      [{ startsAt: inMinutes(40), title: "Career review" }],
      "/x",
    );
    expect(item?.severity).toBe("warning");
    expect(item?.title).toMatch(/Session in 4[01] min/);
    expect(item?.ctaLabel).toBe("View");
  });

  it("escalates to critical once inside the 15-minute join window", () => {
    const item = imminentSessionItem(
      [{ startsAt: inMinutes(5), title: "Career review" }],
      "/x",
    );
    expect(item?.severity).toBe("critical");
    // The label stays "View" at both severities: ctaHref is the appointments
    // list, not the meeting, so "Join" promised a call it could not deliver.
    // Urgency is carried by `severity` and the title instead.
    expect(item?.ctaLabel).toBe("View");
    expect(item?.title).toBe("Starting in 5 min");
  });

  it("uses the exact boundary, not rounded minutes, to decide the window", () => {
    // 15m29s rounds to 15 and used to read as inside the window.
    const justOutside = imminentSessionItem(
      [{ startsAt: new Date(Date.now() + 15 * 60_000 + 29_000), title: "x" }],
      "/x",
    );
    expect(justOutside?.severity).toBe("warning");

    const justInside = imminentSessionItem(
      [{ startsAt: new Date(Date.now() + 14 * 60_000 + 30_000), title: "x" }],
      "/x",
    );
    expect(justInside?.severity).toBe("critical");
  });

  it("keeps a session that is under way, and drops one that has ended", () => {
    expect(
      imminentSessionItem(
        [{ startsAt: inMinutes(-5), endsAt: inMinutes(55), title: "Now" }],
        "/x",
      ),
    ).not.toBeNull();
    expect(
      imminentSessionItem(
        [{ startsAt: inMinutes(-90), endsAt: inMinutes(-30), title: "Over" }],
        "/x",
      ),
    ).toBeNull();
  });

  // #1061 — the join window opens before the start and stays open for the
  // duration, so the single `joinable` flag announced a session 25 minutes in
  // as "starting now". These three are the states a reader has to tell apart.
  describe("distinguishes starting from already running", () => {
    const NOW = new Date("2026-08-01T12:00:00.000Z");
    const at = (minutesFromNow: number) =>
      new Date(NOW.getTime() + minutesFromNow * 60_000);

    it("reads as in progress 25 minutes into an hour-long session", () => {
      const item = imminentSessionItem(
        [{ startsAt: at(-25), endsAt: at(35), title: "Career review" }],
        "/x",
        NOW,
      );
      expect(item?.title).toBe("Session in progress");
      expect(item?.severity).toBe("critical");
    });

    it("reads as starting 5 minutes out", () => {
      const item = imminentSessionItem(
        [{ startsAt: at(5), endsAt: at(65), title: "Career review" }],
        "/x",
        NOW,
      );
      expect(item?.title).toBe("Starting in 5 min");
      expect(item?.severity).toBe("critical");
    });

    it("reads as a countdown an hour out", () => {
      const item = imminentSessionItem(
        [{ startsAt: at(60), endsAt: at(120), title: "Career review" }],
        "/x",
        NOW,
      );
      expect(item?.title).toBe("Session in 60 min");
      expect(item?.severity).toBe("warning");
    });

    it("treats the consecutive rows of one booking as a single session", () => {
      // Two 30-minute rows of the same 12:00–13:00 booking. The second row
      // must not announce itself as a separate session starting in 30 min.
      const item = imminentSessionItem(
        [
          {
            id: "s1",
            appointmentId: "a1",
            startsAt: at(0),
            endsAt: at(30),
            title: "Career review",
          },
          {
            id: "s2",
            appointmentId: "a1",
            startsAt: at(30),
            endsAt: at(60),
            title: "Career review",
          },
        ],
        "/x",
        NOW,
      );
      expect(item?.title).toBe("Session in progress");
    });
  });

  it("surfaces only the soonest — a list belongs on the Appointments tab", () => {
    const item = imminentSessionItem(
      [
        { startsAt: inMinutes(50), title: "Second" },
        { startsAt: inMinutes(20), title: "First" },
      ],
      "/x",
    );
    expect(item?.body).toBe("First");
  });
});

describe("deriveExpertActionItems", () => {
  it("is empty when nothing is blocked on the expert", () => {
    expect(
      deriveExpertActionItems({
        pendingApprovals: 0,
        upcomingSessions: [{ startsAt: inMinutes(600), title: "Far off" }],
        basePath: EXPERT_BASE,
      }),
    ).toEqual([]);
  });

  it("counts the requests to answer and links to Requests", () => {
    const [item] = deriveExpertActionItems({
      pendingApprovals: 3,
      upcomingSessions: [],
      basePath: EXPERT_BASE,
    });
    expect(item.title).toBe("3 requests to answer");
    expect(item.body).toBe(
      "Answer new requests and place the sessions learners have paid for.",
    );
    expect(item.ctaHref).toBe(`${EXPERT_BASE}/requests`);
  });

  it("uses singular wording for one item", () => {
    const [item] = deriveExpertActionItems({
      pendingApprovals: 1,
      upcomingSessions: [],
      basePath: EXPERT_BASE,
    });
    expect(item.title).toBe("1 request to answer");
  });

  it("orders the imminent session ahead of the backlog", () => {
    const items = deriveExpertActionItems({
      pendingApprovals: 2,
      documentsAwaitingReview: 1,
      upcomingSessions: [{ startsAt: inMinutes(5), title: "Now" }],
      basePath: EXPERT_BASE,
    });
    expect(items.map((i) => i.key)).toEqual([
      "session-imminent",
      "pending-requests",
      "documents-review",
    ]);
  });

  it("adds a collaboration-invite row that links to Collaborations", () => {
    const [item] = deriveExpertActionItems({
      pendingApprovals: 0,
      collabInvites: 2,
      upcomingSessions: [],
      basePath: EXPERT_BASE,
    });
    expect(item).toMatchObject({
      key: "collab-invites",
      severity: "info",
      title: "2 collaboration invites to answer",
      ctaHref: `${EXPERT_BASE}/collaborations`,
    });
  });

  it("adds a review-reply row that opens the Needs reply tab", () => {
    const [item] = deriveExpertActionItems({
      pendingApprovals: 0,
      reviewsToReply: 1,
      upcomingSessions: [],
      basePath: EXPERT_BASE,
    });
    expect(item).toMatchObject({
      key: "reviews-reply",
      severity: "info",
      title: "1 review awaits your reply",
      ctaHref: `${EXPERT_BASE}/reviews?tab=needs-reply`,
    });
  });

  it("keeps both new rows info-level, after the warning rows", () => {
    const items = deriveExpertActionItems({
      pendingApprovals: 1,
      collabInvites: 1,
      reviewsToReply: 3,
      upcomingSessions: [],
      basePath: EXPERT_BASE,
    });
    expect(items.map((i) => [i.key, i.severity])).toEqual([
      ["pending-requests", "warning"],
      ["collab-invites", "info"],
      ["reviews-reply", "info"],
    ]);
  });

  it("omits both rows at zero", () => {
    expect(
      deriveExpertActionItems({
        pendingApprovals: 0,
        collabInvites: 0,
        reviewsToReply: 0,
        upcomingSessions: [],
        basePath: EXPERT_BASE,
      }),
    ).toEqual([]);
  });
});

describe("deriveLearnerActionItems", () => {
  it("treats an outstanding payment as critical — the booking isn't confirmed", () => {
    const [item] = deriveLearnerActionItems({
      pendingPaymentCount: 2,
      pendingPaymentTotalPaise: 124_000,
      upcomingSessions: [],
      basePath: LEARNER_BASE,
    });
    expect(item.severity).toBe("critical");
    expect(item.title).toContain("₹1,240");
    expect(item.ctaHref).toBe(`${LEARNER_BASE}/payments?tab=needs-you`);
  });

  it("writes the outstanding total in paise like the rows under it", () => {
    const [item] = deriveLearnerActionItems({
      pendingPaymentCount: 2,
      pendingPaymentTotalPaise: 578_090,
      upcomingSessions: [],
      basePath: LEARNER_BASE,
    });
    expect(item.title).toBe("2 payments are outstanding (₹5,780.90)");
  });

  it("omits the amount when it isn't known", () => {
    const [item] = deriveLearnerActionItems({
      pendingPaymentCount: 1,
      upcomingSessions: [],
      basePath: LEARNER_BASE,
    });
    expect(item.title).toBe("1 payment is outstanding");
  });

  it("is empty with nothing owed and nothing imminent", () => {
    expect(
      deriveLearnerActionItems({
        pendingPaymentCount: 0,
        upcomingSessions: [],
        basePath: LEARNER_BASE,
      }),
    ).toEqual([]);
  });
});

it("asks the expert for a missed webinar's new date, with the time it must be set by", () => {
  const items = deriveExpertActionItems({
    pendingApprovals: 0,
    upcomingSessions: [],
    basePath: EXPERT_BASE,
    missedWebinars: [
      {
        appointmentId: "apt-w",
        title: "Pitch clinic",
        deadline: "2026-12-23T12:00:00.000Z",
      },
    ],
  });
  expect(items).toEqual([
    expect.objectContaining({
      title: "Set a new date for Pitch clinic",
      body: expect.stringMatching(/23 Dec.*5:30.*refunded in full/),
      ctaHref: `${EXPERT_BASE}/appointments/apt-w`,
    }),
  ]);
});
