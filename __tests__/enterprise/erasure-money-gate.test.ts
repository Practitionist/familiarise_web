/**
 * @vitest-environment node
 */

/**
 * The erasure route refuses with ERASURE_BLOCKED_MONEY_IN_FLIGHT while a payout, an unpaid earning, a
 * sole-owner invoice or a live dispute exists; the scrub nulls the learner's own text in its transaction.
 */

// Digital product erasure has its own suite; these scrubs own no products.
// The scrub's recording-upload abort has its own tests (erasure-recording-uploads).
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
// Session-document erasure has its own suite; this one pins the money gate.
vi.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: vi.fn(async () => []),
}));
// The person's Stream copy is deleted at the first attempt.
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<
    typeof import("../fixtures/erasure-stream-client-stub")
  >("../fixtures/erasure-stream-client-stub")),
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
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: {
        user: { id: "admin_1", role: "ADMIN" },
        session: { createdAt: new Date() },
      },
    };
  }),
}));
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));
vi.mock("../../lib/api/organizations/seat-count", () => ({
  releaseSeatsForTerminatedAssignments: vi.fn(async () => undefined),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/collaborators/ending", () => ({
  endCollaborationsForUser: vi.fn(async () => []),
}));

const mockDeleteSubscriber = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: () => mockDeleteSubscriber(),
}));

const counts = vi.hoisted(() => ({
  expertPayout: 0,
  expertEarnings: 0,
  dispute: 0,
  organizationInvoice: 0,
}));
const tx = await vi.hoisted(async () => {
  const { supportScrubModels } =
    await import("../fixtures/support-erasure-models");
  return {
    ...supportScrubModels(),
    user: {
      update: vi.fn(async function () {
        return {};
      }),
    },
    // The scrub re-reads the user's bookings on its own transaction: none, and no expert profile.
    expertProfile: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
      findFirst: vi.fn(async () => null),
    },
    learnerProfile: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    // The scrub clears payout accounts by owner on every erasure, any accounts or none.
    payoutAccount: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    trial: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      count: vi.fn(async () => 0),
    },
    consultation: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      count: vi.fn(async () => 0),
    },
    mentorship: { count: vi.fn(async () => 0) },
    appointment: { count: vi.fn(async () => 0) },
    session: {
      deleteMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    account: {
      deleteMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    passkey: {
      deleteMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    consentArtifact: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    erasureRequest: {
      updateManyAndReturn: vi.fn(async () => [
        { id: "0193a8b2-0000-7000-8000-0000000000e1" },
      ]),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      findUnique: vi.fn(async function () {
        return { noticeEmail: null };
      }),
    },
    // The scrub marks the person's chats in its transaction.
    chatChannelDirtyMark: {
      createMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    $queryRaw: vi.fn(async () => []),
  };
});
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    erasureRequest: {
      findUnique: vi.fn(async function () {
        return {
          id: "0193a8b2-0000-7000-8000-0000000000e1",
          userId: "u1",
          status: "PENDING",
        };
      }),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    // No vendor erasure step is owed, so a clean scrub completes the request.
    vendorErasureOutbox: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
      findMany: vi.fn(async () => []),
    },
    streamRevocationOutbox: { findMany: vi.fn(async () => []) },
    user: {
      findUnique: vi.fn(async function () {
        return {
          id: "u1",
          erasedAt: null,
          pseudonymousId: null,
        };
      }),
    },
    orgMembership: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    },
    // The scrub reads payout accounts to off-board RazorpayX.
    payoutAccount: { findMany: vi.fn(async () => []) },
    expertPayout: { count: vi.fn(async () => counts.expertPayout) },
    expertEarnings: {
      count: vi.fn(async () => counts.expertEarnings),
    },
    dispute: { count: vi.fn(async () => counts.dispute) },
    organizationInvoice: {
      count: vi.fn(async () => counts.organizationInvoice),
    },
    opsActionLog: {
      create: vi.fn(async () => ({ id: "audit" })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    // The user hosts and holds no live booking; that gate has its own suite.
    expertProfile: { findFirst: vi.fn(async () => null) },
    consultation: { count: vi.fn(async () => 0) },
    mentorship: { count: vi.fn(async () => 0) },
    trial: { count: vi.fn(async () => 0) },
    appointment: { count: vi.fn(async () => 0) },
    $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
  },
}));

import "../fixtures/erasure-side-legs-free";
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
import prisma from "../../lib/prisma";
import { POST } from "../../app/api/admin/erasure-requests/[id]/process/route";
import { eraseRequest } from "../fixtures/erasure-door";

const REQUEST_ID = "0193a8b2-0000-7000-8000-0000000000e1";
const post = () =>
  POST(eraseRequest(REQUEST_ID), {
    params: Promise.resolve({ id: REQUEST_ID }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockDeleteSubscriber.mockResolvedValue(true);
  counts.expertPayout = 0;
  counts.expertEarnings = 0;
  counts.dispute = 0;
  counts.organizationInvoice = 0;
});

describe("erasure money gate and learner free text (#1598 P4-P0-05)", () => {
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

  it("scrubs a clean user and nulls the learner's goals in the transaction", async () => {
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
    expect(body.counts).toMatchObject({ activeMentorships: 1 });
    // The transaction threw before its later writes, so it rolls back whole.
    expect(tx.account.deleteMany).not.toHaveBeenCalled();
    expect(tx.erasureRequest.updateMany).toHaveBeenCalledWith({
      where: {
        id: "0193a8b2-0000-7000-8000-0000000000e1",
        status: "IN_PROGRESS",
        user: { erasedAt: null },
      },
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
        where: {
          id: "0193a8b2-0000-7000-8000-0000000000e1",
          status: { in: ["PENDING", "IN_PROGRESS"] },
        },
        data: expect.objectContaining({
          status: "IN_PROGRESS",
        }),
      }),
    );
  });
});
