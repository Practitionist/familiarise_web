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
} from "@/lib/dashboard/action-items";

const EXPERT_BASE = "/dashboard/expert/c1";
const LEARNER_BASE = "/dashboard/learner/e1";

describe("deriveExpertActionItems", () => {
  it("is empty when nothing is blocked on the expert", () => {
    expect(
      deriveExpertActionItems({
        pendingApprovals: 0,
        basePath: EXPERT_BASE,
      }),
    ).toEqual([]);
  });

  it("counts the requests to answer and links to Requests", () => {
    const [item] = deriveExpertActionItems({
      pendingApprovals: 3,
      basePath: EXPERT_BASE,
    });
    expect(item.title).toBe("3 booking requests to answer");
    expect(item.body).toBe(
      "Answer new requests and place the sessions learners have paid for.",
    );
    expect(item.ctaHref).toBe(`${EXPERT_BASE}/requests`);
  });

  it("uses singular wording for one item", () => {
    const [item] = deriveExpertActionItems({
      pendingApprovals: 1,
      basePath: EXPERT_BASE,
    });
    expect(item.title).toBe("1 booking request to answer");
  });

  // Home's next-session panel and coming days show every booking once.
  it("never adds a row for a session", () => {
    const items = deriveExpertActionItems({
      pendingApprovals: 2,
      documentsAwaitingReview: 1,
      basePath: EXPERT_BASE,
    });
    expect(items.map((i) => i.key)).toEqual([
      "pending-requests",
      "documents-review",
    ]);
  });

  it("adds a collaboration-invite row that links to Collaborations", () => {
    const [item] = deriveExpertActionItems({
      pendingApprovals: 0,
      collabInvites: 2,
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
        basePath: EXPERT_BASE,
      }),
    ).toEqual([]);
  });
});

describe("deriveLearnerActionItems", () => {
  it("is empty when nothing is blocked on the learner", () => {
    expect(deriveLearnerActionItems({ basePath: LEARNER_BASE })).toEqual([]);
  });

  it("names the day a pay link lapsed and offers to ask again", () => {
    const [item] = deriveLearnerActionItems({
      basePath: LEARNER_BASE,
      lapsedPayLinks: [
        {
          id: "c1",
          expertName: "Asha Rao",
          title: "Career chat",
          expiredOn: "18 Sep 2026",
          href: "/explore/experts/cp-1",
        },
      ],
    });
    expect(item).toMatchObject({
      title: "Your payment link for Asha Rao expired on 18 Sep 2026",
      body: "Career chat. Ask Asha Rao for a new link, or book another time.",
      ctaLabel: "Request again",
      ctaHref: "/explore/experts/cp-1",
    });
  });
});

it("asks the expert for a missed webinar's new date, with the time it must be set by", () => {
  const items = deriveExpertActionItems({
    pendingApprovals: 0,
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

it("asks the expert whether an event below their minimum should run", () => {
  const items = deriveExpertActionItems({
    pendingApprovals: 0,
    basePath: EXPERT_BASE,
    shortGroups: [
      {
        appointmentId: "apt-s",
        title: "Pitch clinic",
        deadline: "2026-12-23T12:00:00.000Z",
      },
    ],
  });
  expect(items).toEqual([
    expect.objectContaining({
      title: "Decide if Pitch clinic should run",
      body: expect.stringMatching(/23 Dec.*5:30.*refund everyone/),
      ctaHref: `${EXPERT_BASE}/appointments/apt-s`,
    }),
  ]);
});
