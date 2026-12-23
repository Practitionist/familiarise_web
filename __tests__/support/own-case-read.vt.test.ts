/** @vitest-environment node */
import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCase: { findFirst: vi.fn() },
    supportCaseMessage: { findMany: vi.fn() },
    supportFinancialRecommendation: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("../../lib/support/case-access", async () => ({
  ...(await vi.importActual<typeof import("../../lib/support/case-access")>(
    "../../lib/support/case-access",
  )),
  visibleCaseWhere: vi.fn(async function () {
    return { deletedAt: null };
  }),
  canCorrespondOnCase: vi.fn(async () => true),
}));
vi.mock("../../lib/support/case-workspace", () => ({
  TIMELINE_LIMIT: 200,
  readPayment: vi.fn(async () => null),
}));
import { readOwnSupportCase } from "../../lib/support/own-case-read";
import { canCorrespondOnCase } from "../../lib/support/case-access";
import { readPayment } from "../../lib/support/case-workspace";

const db = (
  (await import("../../lib/prisma")) as unknown as {
    default: {
      supportCase: { findFirst: Mock };
      supportCaseMessage: { findMany: Mock };
      supportFinancialRecommendation: { findMany: Mock };
    };
  }
).default;
const cases = db.supportCase.findFirst;
const messages = db.supportCaseMessage.findMany;
const access = vi.mocked(canCorrespondOnCase, { deep: true });
const payment = vi.mocked(readPayment, { deep: true });
const now = new Date("2026-10-19T10:00:00Z");
const fixture = {
  id: "case-1",
  title: "Payment help",
  referenceNumber: "FAM-2026-000001",
  category: "PAYMENT_STATUS",
  issueType: null,
  status: "RESOLVED",
  createdAt: now,
  resolvedAt: now,
  ackDueAt: now,
  csatRating: 4,
  appointmentId: null,
  ownershipScope: "PERSONAL",
  organizationId: null,
  organization: null,
  subjects: [],
  requesterUserId: "user-1",
  submitterUserId: "user-1",
};
beforeEach(() => {
  vi.clearAllMocks();
  access.mockResolvedValue(true);
  messages.mockResolvedValue([]);
});

it("reads only canonical rows with a private-message exclusion and returns current rating", async () => {
  cases.mockResolvedValue(fixture);
  const view = await readOwnSupportCase("case-1", "user-1");
  expect(view).toMatchObject({
    key: "c_case-1",
    caseId: "case-1",
    resolvedAt: now.toISOString(),
    csatRating: 4,
    canReply: true,
  });
  expect(messages).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { caseId: "case-1", isInternal: false },
      take: -201,
      orderBy: { seq: "asc" },
    }),
  );
});

it("returns the most recent 200 messages and an older cursor", async () => {
  cases.mockResolvedValue(fixture);
  messages.mockResolvedValue(
    Array.from({ length: 201 }, (_, i) => ({
      id: `m${i}`,
      seq: i + 1,
      sender: "USER",
      body: "body",
      createdAt: now,
      authorUser: null,
    })),
  );
  const view = await readOwnSupportCase("case-1", "user-1");
  expect(view?.timeline).toHaveLength(200);
  expect(view?.timeline[0].seq).toBe(2);
  expect(view?.hasMore).toBe(true);
  expect(view?.nextBeforeSeq).toBe(2);
});

it("returns a summary without fetching transcript for the subject of a personal org-filed case", async () => {
  access.mockResolvedValue(false);
  cases.mockResolvedValue({ ...fixture, submitterUserId: "org-operator" });
  const view = await readOwnSupportCase("case-1", "user-1");
  expect(view).toMatchObject({
    subject: "Organization support case",
    timeline: [],
    payment: null,
    csatRating: null,
    filedByOrganizationNotice: true,
    canReply: false,
  });
  expect(messages).not.toHaveBeenCalled();
  expect(view?.refunds).toEqual([]);
  expect(db.supportFinancialRecommendation.findMany).not.toHaveBeenCalled();
});

it("retains the transcript for an authorized organization successor", async () => {
  cases.mockResolvedValue({
    ...fixture,
    ownershipScope: "ORG_OPERATIONS",
    submitterUserId: "old-operator",
  });
  await readOwnSupportCase("case-1", "successor");
  expect(messages).toHaveBeenCalled();
});

it("refuses a selected case to a viewer who neither filed it nor is its subject", async () => {
  access.mockResolvedValue(false);
  cases.mockResolvedValue({
    ...fixture,
    appointmentId: "appt-1",
    subjects: [{ subjectType: "PAYMENT", subjectId: "payment-private" }],
  });

  await expect(
    readOwnSupportCase("case-1", "co-presenter"),
  ).resolves.toBeNull();
  expect(payment).not.toHaveBeenCalled();
  expect(messages).not.toHaveBeenCalled();
});

it("keeps requester summary access after an organization grant is lost", async () => {
  access.mockResolvedValue(false);
  cases.mockResolvedValue({
    ...fixture,
    ownershipScope: "ORG_OPERATIONS",
    subjects: [{ subjectType: "PAYMENT", subjectId: "payment-private" }],
  });

  await expect(readOwnSupportCase("case-1", "user-1")).resolves.toMatchObject({
    filedByOrganizationNotice: true,
    canReply: false,
    payment: null,
    csatRating: null,
    timeline: [],
  });
  expect(payment).not.toHaveBeenCalled();
  expect(messages).not.toHaveBeenCalled();
});

it("tells the customer a reply is owed until a person replies, whatever the receipt acknowledged", async () => {
  const receipt = new Date("2026-10-19T09:00:00Z");
  cases.mockResolvedValue({
    ...fixture,
    status: "OPEN",
    resolvedAt: null,
    acknowledgedAt: receipt,
    firstAgentReplyAt: null,
  });
  const view = await readOwnSupportCase("case-1", "user-1");
  expect(view).toMatchObject({ firstReplyAt: null, followUpPending: false });
  expect(view).not.toHaveProperty("acknowledgedAt");
});

it("shows a resolved case's unanswered follow-up as pending, and not once staff answer it", async () => {
  const later = new Date(now.getTime() + 60_000);
  cases.mockResolvedValue({
    ...fixture,
    activeChannel: "HUMAN",
    lastMessageAt: later,
    awaitingUserSinceAt: null,
  });
  expect(await readOwnSupportCase("case-1", "user-1")).toMatchObject({
    followUpPending: true,
  });
  cases.mockResolvedValue({
    ...fixture,
    activeChannel: "HUMAN",
    lastMessageAt: later,
    awaitingUserSinceAt: later,
  });
  expect(await readOwnSupportCase("case-1", "user-1")).toMatchObject({
    followUpPending: false,
  });
});

it.each([
  ["BANK", "pay_individual", 40_000],
  ["ORGANISATION", "org_wallet_booking", 40_000],
  ["CREDITS", "free_booking", 0],
] as const)(
  "says a refund went to %s for a payment %s",
  async (returnedTo, paymentIntent, amountPaise) => {
    cases.mockResolvedValue(fixture);
    db.supportFinancialRecommendation.findMany.mockResolvedValue([
      {
        payment: { paymentIntent },
        refund: {
          id: "refund-1",
          amountPaise,
          status: "SUCCEEDED",
          cascadedAt: now,
          updatedAt: now,
        },
      },
    ]);
    const view = await readOwnSupportCase("case-1", "user-1");
    expect(view?.refunds).toEqual([
      expect.objectContaining({ returnedTo, state: "REFUNDED" }),
    ]);
  },
);
