/**
 * @jest-environment node
 */

/**
 * #1598 P4-P0-05 / #1584 P1-ER01 — the erasure process route ran `scrubUser`
 * with no money-in-flight check, and the scrub left the consultee's own free
 * text (profile goals, trial notes, consultation request notes) intact. The
 * route now refuses with ERASURE_BLOCKED_MONEY_IN_FLIGHT while a payout, an
 * unpaid earning, a sole-owner invoice or a live dispute exists, and the scrub
 * nulls the consultee text inside its transaction.
 */

// Digital product erasure has its own suite; these scrubs own no products.
// The scrub's recording-upload abort has its own tests (erasure-recording-uploads).
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
// Session-document erasure has its own suite; this one pins the money gate.
jest.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: jest.fn(async () => []),
}));
// The person's Stream copy is deleted at the first attempt.
jest.mock("../../lib/stream-client", () => ({
  ...jest.requireActual("../fixtures/erasure-stream-client-stub"),
  withStreamCircuitBreaker: (run: () => unknown) => run(),
  getStreamChatClient: () => ({
    revokeUserToken: async () => ({}),
    deleteUsers: async () => ({}),
    queryChannels: async () => [],
  }),
  getStreamVideoClient: () => ({
    video: { queryCalls: async () => ({ calls: [] }) },
  }),
}));
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: jest.fn(async () => ({
    session: { user: { id: "admin_1" } },
  })),
}));
jest.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: jest.fn(async () => undefined),
}));
jest.mock("../../lib/api/organizations/seat-count", () => ({
  releaseSeatsForTerminatedAssignments: jest.fn(async () => undefined),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/collaborators/ending", () => ({
  endCollaborationsForUser: jest.fn(async () => []),
}));

const mockDeleteSubscriber = jest.fn(async () => true);
jest.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
}));
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: () => mockDeleteSubscriber(),
}));

const counts = {
  consultantPayout: 0,
  expertEarnings: 0,
  dispute: 0,
  organizationInvoice: 0,
};
const tx = {
  ...supportScrubModels(),
  user: { update: jest.fn(async () => ({})) },
  // The scrub re-reads the user's bookings on its own transaction: none, and no expert profile.
  expertProfile: {
    updateMany: jest.fn(async () => ({ count: 0 })),
    findFirst: jest.fn(async () => null),
  },
  learnerProfile: { updateMany: jest.fn(async () => ({ count: 1 })) },
  // The scrub clears payout accounts by owner on every erasure, any accounts or none.
  payoutAccount: { updateMany: jest.fn(async () => ({ count: 0 })) },
  trial: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    count: jest.fn(async () => 0),
  },
  consultation: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    count: jest.fn(async () => 0),
  },
  mentorship: { count: jest.fn(async () => 0) },
  appointment: { count: jest.fn(async () => 0) },
  session: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  account: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  passkey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  consentArtifact: { updateMany: jest.fn(async () => ({ count: 0 })) },
  erasureRequest: {
    updateManyAndReturn: jest.fn(async () => [{ id: "er_1" }]),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async () => ({ noticeEmail: null })),
  },
  // The scrub marks the person's chats in its transaction.
  chatChannelDirtyMark: { createMany: jest.fn(async () => ({ count: 1 })) },
  $queryRaw: jest.fn(async () => []),
};
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    erasureRequest: {
      findUnique: jest.fn(async () => ({
        id: "er_1",
        userId: "u1",
        status: "PENDING",
      })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    // No vendor erasure step is owed, so a clean scrub completes the request.
    vendorErasureOutbox: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findMany: jest.fn(async () => []),
    },
    streamRevocationOutbox: { findMany: jest.fn(async () => []) },
    user: {
      findUnique: jest.fn(async () => ({
        id: "u1",
        erasedAt: null,
        pseudonymousId: null,
      })),
    },
    orgMembership: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
    // #1771 row 5 — the scrub reads payout accounts to off-board RazorpayX.
    payoutAccount: { findMany: jest.fn(async () => []) },
    expertPayout: { count: jest.fn(async () => counts.consultantPayout) },
    expertEarnings: {
      count: jest.fn(async () => counts.expertEarnings),
    },
    dispute: { count: jest.fn(async () => counts.dispute) },
    organizationInvoice: {
      count: jest.fn(async () => counts.organizationInvoice),
    },
    // The user hosts and holds no live booking; that gate has its own suite.
    expertProfile: { findFirst: jest.fn(async () => null) },
    consultation: { count: jest.fn(async () => 0) },
    mentorship: { count: jest.fn(async () => 0) },
    trial: { count: jest.fn(async () => 0) },
    appointment: { count: jest.fn(async () => 0) },
    $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
  },
}));

import "../fixtures/erasure-side-legs-free";
jest.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: jest.fn(async () => []),
  purgeErasedCreatorFiles: jest.fn(async () => []),
}));
import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { POST } from "../../app/api/admin/erasure-requests/[id]/process/route";
import { supportScrubModels } from "../fixtures/support-erasure-models";

function post() {
  return POST(
    new NextRequest(
      "http://localhost/api/admin/erasure-requests/er_1/process",
      {
        method: "POST",
      },
    ),
    { params: Promise.resolve({ id: "er_1" }) },
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDeleteSubscriber.mockResolvedValue(true);
  counts.consultantPayout = 0;
  counts.expertEarnings = 0;
  counts.dispute = 0;
  counts.organizationInvoice = 0;
});

describe("erasure money gate and consultee free text (#1598 P4-P0-05)", () => {
  it("refuses a user with a BATCHED earning with the typed code and never scrubs", async () => {
    counts.expertEarnings = 1;

    const res = await post();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("ERASURE_BLOCKED_MONEY_IN_FLIGHT");
    expect(body.counts).toMatchObject({ unsettledEarnings: 1 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    // The request was not moved to IN_PROGRESS either.
    expect(prisma.erasureRequest.updateMany).not.toHaveBeenCalled();
  });

  it("scrubs a clean user and nulls the consultee's goals in the transaction", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    expect(tx.learnerProfile.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: expect.objectContaining({ goals: null, aboutMe: null }),
    });
  });

  it("a plan that committed after the door's check is caught inside the scrub's transaction: 409, nothing scrubbed, request back to PENDING", async () => {
    tx.mentorship.count.mockResolvedValueOnce(1);

    const res = await post();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("ERASURE_BLOCKED_ACTIVE_BOOKINGS");
    expect(body.counts).toMatchObject({ activeSubscriptions: 1 });
    // The transaction threw before its later writes, so it rolls back whole.
    expect(tx.account.deleteMany).not.toHaveBeenCalled();
    expect(tx.erasureRequest.updateMany).toHaveBeenCalledWith({
      where: { id: "er_1", status: "IN_PROGRESS", user: { erasedAt: null } },
      data: { status: "PENDING" },
    });
  });

  it("keeps ErasureRequest in IN_PROGRESS and answers 202 when a vendor erasure leg fails", async () => {
    mockDeleteSubscriber.mockResolvedValueOnce(false);

    const res = await post();
    const body = await res.json();

    expect(res.status).toBe(202);
    expect(body.status).toBe("IN_PROGRESS");
    expect(body.vendorFailures).toHaveLength(1);
    expect(prisma.erasureRequest.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "er_1", status: { in: ["PENDING", "IN_PROGRESS"] } },
        data: expect.objectContaining({
          status: "IN_PROGRESS",
        }),
      }),
    );
  });
});
