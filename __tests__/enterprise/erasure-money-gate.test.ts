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
jest.mock("../../lib/compliance/erasure/profile-files", () => ({
  scrubProfileFilesTx: jest.fn(async () => ({
    "profile-images": [],
    "profile-media": [],
    documents: [],
  })),
  purgeProfileFiles: jest.fn(async () => []),
  retryProfileFiles: jest.fn(async () => []),
}));
jest.mock("../../lib/storage/multipart-upload", () => ({
  abortUserUploadsTx: jest.fn(async () => []),
  releaseErasedUserUploads: jest.fn(async () => []),
  retryErasedUserUploads: jest.fn(async () => []),
}));
jest.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: jest.fn(),
}));
jest.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: jest.fn(async () => []),
  purgeErasedCreatorFiles: jest.fn(async () => []),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
// Session-document erasure has its own suite; this one pins the money gate.
jest.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: jest.fn(async () => []),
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
  consultantEarnings: 0,
  dispute: 0,
  organizationInvoice: 0,
};
const tx = {
  ...supportScrubModels(),
  user: { update: jest.fn(async () => ({})) },
  // The scrub re-reads the user's bookings on its own transaction: none, and no expert profile.
  consultantProfile: {
    updateMany: jest.fn(async () => ({ count: 0 })),
    findFirst: jest.fn(async () => null),
  },
  consulteeProfile: { updateMany: jest.fn(async () => ({ count: 1 })) },
  trial: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    count: jest.fn(async () => 0),
  },
  consultation: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    count: jest.fn(async () => 0),
  },
  subscription: { count: jest.fn(async () => 0) },
  appointment: { count: jest.fn(async () => 0) },
  session: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  account: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  consentArtifact: { updateMany: jest.fn(async () => ({ count: 0 })) },
  erasureRequest: { findFirst: jest.fn(async () => null) },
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
      update: jest.fn(async () => ({})),
    },
    user: {
      findUnique: jest.fn(async () => ({
        id: "u1",
        erasedAt: null,
        pseudonymousId: null,
      })),
    },
    membership: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
    // #1771 row 5 — the scrub reads payout accounts to off-board RazorpayX.
    payoutAccount: { findMany: jest.fn(async () => []) },
    consultantPayout: { count: jest.fn(async () => counts.consultantPayout) },
    consultantEarnings: {
      count: jest.fn(async () => counts.consultantEarnings),
    },
    dispute: { count: jest.fn(async () => counts.dispute) },
    organizationInvoice: {
      count: jest.fn(async () => counts.organizationInvoice),
    },
    // The user hosts and holds no live booking; that gate has its own suite.
    consultantProfile: { findFirst: jest.fn(async () => null) },
    consultation: { count: jest.fn(async () => 0) },
    subscription: { count: jest.fn(async () => 0) },
    trial: { count: jest.fn(async () => 0) },
    appointment: { count: jest.fn(async () => 0) },
    $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
  },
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
  counts.consultantEarnings = 0;
  counts.dispute = 0;
  counts.organizationInvoice = 0;
});

describe("erasure money gate and consultee free text (#1598 P4-P0-05)", () => {
  it("refuses a user with a BATCHED earning with the typed code and never scrubs", async () => {
    counts.consultantEarnings = 1;

    const res = await post();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("ERASURE_BLOCKED_MONEY_IN_FLIGHT");
    expect(body.counts).toMatchObject({ unsettledEarnings: 1 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    // The request was not moved to IN_PROGRESS either.
    expect(prisma.erasureRequest.update).not.toHaveBeenCalled();
  });

  it("scrubs a clean user and nulls the consultee's goals in the transaction", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    expect(tx.consulteeProfile.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
      data: { goals: null },
    });
    expect(tx.trial.updateMany).toHaveBeenCalledWith({
      where: { consulteeProfile: { userId: "u1" } },
      data: { notes: null },
    });
    expect(tx.consultation.updateMany).toHaveBeenCalledWith({
      where: { requestedBy: { userId: "u1" } },
      data: { requestNotes: null },
    });
  });

  it("a plan that committed after the door's check is caught inside the scrub's transaction: 409, nothing scrubbed, request back to PENDING", async () => {
    tx.subscription.count.mockResolvedValueOnce(1);

    const res = await post();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("ERASURE_BLOCKED_ACTIVE_BOOKINGS");
    expect(body.counts).toMatchObject({ activeSubscriptions: 1 });
    // The transaction threw before its later writes, so it rolls back whole.
    expect(tx.account.deleteMany).not.toHaveBeenCalled();
    expect(prisma.erasureRequest.update).toHaveBeenLastCalledWith({
      where: { id: "er_1" },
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
    expect(prisma.erasureRequest.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "er_1" },
        data: expect.objectContaining({
          status: "IN_PROGRESS",
        }),
      }),
    );
  });
});
