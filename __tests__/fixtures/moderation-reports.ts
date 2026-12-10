/** Fixtures shared by the rendered Moderation tests: one report as each route sends it. */

export const REPORT_ID = "0193a1b2-0000-7000-8000-000000000001";
export const NEXT_REPORT_ID = "0193a1b2-0000-7000-8000-000000000002";
const AT = "2026-12-01T06:00:00.000Z";

const reporter = {
  id: "u-reporter",
  name: "Asha Rao",
  email: "asha@example.com",
  image: null,
  role: "CONSULTANT",
};
const target = {
  id: "u-target",
  name: "Kiran Shah",
  email: "kiran@example.com",
  image: null,
  role: "LEARNER",
  banned: false,
  banExpires: null,
};

/** A report as `GET /api/staff/moderation/reports` lists it. */
export const listReport = (over: Record<string, unknown> = {}) => ({
  id: REPORT_ID,
  type: "REVIEW",
  status: "PENDING",
  reason: "SPAM_OR_FAKE",
  description: null,
  contentText: "Never turned up",
  contentUrl: null,
  streamMessageId: null,
  streamChannelCid: null,
  reportCount: 3,
  reportedBy: reporter,
  targetUser: target,
  reviewId: "rev-1",
  review: {
    id: "rev-1",
    rating: 1,
    reviewDescription: "Never turned up",
    appointmentId: "appt-1",
    expertProfile: { user: { name: "Asha Rao" } },
  },
  contextSignals: { hasRefund: true, hasOpenTicket: true, hasDispute: true },
  organizationId: null,
  assignedToId: null,
  actionCount: 0,
  latestAction: null,
  supportCase: null,
  createdAt: AT,
  resolvedAt: null,
  ...over,
});

export const reportsPage = (reports: unknown[]) => ({
  reports,
  counts: {
    total: reports.length,
    pending: reports.length,
    underReview: 0,
    dismissed: 0,
    actionTaken: 0,
    escalated: 0,
  },
  capabilities: { canModerateUsers: true },
  pagination: {
    total: reports.length,
    page: 1,
    limit: 20,
    totalPages: 1,
    hasMore: false,
  },
});

/** A report as `GET /api/staff/moderation/reports/[reportId]` sends it. */
export const detailBody = (
  over: Record<string, unknown> = {},
  canModerateUsers = true,
) => ({
  report: {
    id: REPORT_ID,
    type: "REVIEW",
    status: "PENDING",
    reason: "SPAM_OR_FAKE",
    description: "They never met",
    contentText: "Never turned up",
    contentUrl: null,
    streamMessageId: null,
    streamChannelCid: null,
    reportCount: 3,
    reportedBy: reporter,
    targetUser: target,
    reviewId: "rev-1",
    review: {
      id: "rev-1",
      rating: 1,
      reviewDescription: "Never turned up",
      appointmentId: "appt-1",
      createdAt: AT,
      deletedAt: null,
      removedBy: null,
      isAnonymous: true,
      replyBody: null,
      replyDeletedAt: null,
      replyRemovedBy: null,
      editedAt: null,
      expertProfile: { user: { name: "Asha Rao" } },
      learnerProfile: { id: "lp-1", user: { name: "Kiran Shah" } },
      moderationActions: [
        {
          actionType: "REVIEW_EXCLUDED_FROM_AGGREGATE",
          notes: "Unverified claim",
          createdAt: AT,
          takenBy: { id: "op-2", name: "Meera" },
        },
      ],
    },
    actions: [],
    supportCase: null,
    bookingContext: null,
    exclusionDropsBelowGate: false,
    createdAt: AT,
    resolvedAt: null,
    ...over,
  },
  capabilities: { canModerateUsers },
});

export const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});
