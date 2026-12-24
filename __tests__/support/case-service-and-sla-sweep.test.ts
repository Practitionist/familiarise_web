/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: vi.fn(async () => null),
}));
vi.mock("../../lib/email/deliver", () => ({
  stage: vi.fn(async () => null),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    supportCase: {
      fields: { resolvedAt: "resolvedAt" },
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    supportCaseMessage: {
      findUnique: vi.fn(),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(),
      create: vi.fn(),
    },
    supportCaseEvent: { create: vi.fn() },
    user: {
      findMany: vi.fn(async () => [{ id: "staff" }]),
      findUnique: vi.fn(),
    },
    orgMembership: { findUnique: vi.fn(), findMany: vi.fn(async () => []) },
    appointment: { findMany: vi.fn(async () => []) },
    expertProfile: { findMany: vi.fn(async () => []) },
    supportCaseCounter: {
      upsert: vi.fn(async function () {
        return { nextSeq: 2 };
      }),
    },
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation((callback: (tx: typeof db) => unknown) =>
    callback(db),
  );
  return {
    __esModule: true,
    default: db,
    ALLOCATION_TX_MAX_WAIT_MS: 1000,
    ALLOCATION_TX_TIMEOUT_MS: 1000,
  };
});
import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import {
  appendSupportCaseTurn,
  createOrReuseSupportCase,
  readSupportCaseForViewer,
  submitSupportCaseCsat,
  supportMonthlyComplianceReport,
  stageComplaintReceiptEmailsTx,
  stageSupportCaseIntakeTx,
} from "../../lib/support/case-service";
import { getAppUrl } from "../../lib/url";
import { supportDeadline } from "../../lib/support/deadline-policy";
import { slaStateOf } from "../../lib/support/sla";
import { stageBell } from "../../lib/novu/stage-bell";
import { stage as stageEmail } from "../../lib/email/deliver";
import { supportRequestHref } from "../../lib/novu/resolve-href";
const cases = prisma.supportCase;
const now = new Date("2026-10-20T00:00:00Z");
const record = (overrides: Record<string, unknown> = {}) => ({
  id: "case",
  referenceNumber: "FAM-2026-000001",
  title: "Help",
  description: "Complaint",
  category: "GENERAL",
  status: "OPEN",
  requesterUserId: "customer",
  submitterUserId: "customer",
  ownershipScope: "PERSONAL",
  organizationId: null,
  appointmentId: null,
  externalRequesterEmail: null,
  assignedToId: null,
  createdAt: now,
  updatedAt: now,
  awaitingUserSinceAt: null,
  pausedSeconds: 0,
  lastMessageAt: now,
  messageSeq: 1,
  deletedAt: null,
  resolvedAt: null,
  closedAt: null,
  csatRating: null,
  messages: [],
  subjects: [],
  events: [],
  ...overrides,
});

const presenterBooking = () => ({
  id: "appt-1",
  participants: [],
  consultation: null,
  mentorship: null,
  webinar: {
    webinarPlan: {
      expertProfileId: null,
      collaborators: [{ expertProfileId: "presenter-profile" }],
    },
  },
  class: null,
  payments: [],
});

const mockPresenter = () => {
  (prisma.appointment.findMany as Mock).mockResolvedValueOnce([
    presenterBooking(),
  ]);
  (prisma.expertProfile.findMany as Mock).mockResolvedValueOnce([
    { id: "presenter-profile", user: { id: "presenter" } },
  ]);
};

beforeEach(() => {
  vi.clearAllMocks();
  (cases.updateMany as Mock).mockResolvedValue({ count: 1 });
  (cases.findUnique as Mock).mockResolvedValue(record());
  (cases.findUniqueOrThrow as Mock).mockResolvedValue({ messageSeq: 2 });
  (prisma.supportCaseMessage.findUnique as Mock).mockResolvedValue(null);
  (prisma.supportCaseMessage.create as Mock).mockResolvedValue({
    id: "message",
    seq: 2,
  });
  (prisma.orgMembership.findMany as Mock).mockResolvedValue([]);
  (prisma.appointment.findMany as Mock).mockReset().mockResolvedValue([]);
  (prisma.expertProfile.findMany as Mock).mockReset().mockResolvedValue([]);
  (prisma.user.findMany as Mock)
    .mockReset()
    .mockResolvedValue([{ id: "staff" }]);
});
it("replays an intake only within its submitting party", async () => {
  (cases.findFirst as Mock).mockResolvedValueOnce(record());
  const result = await createOrReuseSupportCase(
    {
      title: "Help",
      description: "Complaint",
      category: "GENERAL",
      requesterUserId: "customer",
      submitterUserId: "customer",
      clientIntakeId: "same-browser-retry",
    },
    now,
  );
  expect(result.reused).toBe(true);
  expect(cases.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        submitterUserId: "customer",
        clientIntakeId: "same-browser-retry",
      },
    }),
  );
  expect(cases.create).not.toHaveBeenCalled();
});
it("returns the winning case when a concurrent intake with the same retry key commits first", async () => {
  const duplicate = new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed",
    { code: "P2002", clientVersion: "test" },
  );
  (prisma.$transaction as Mock).mockRejectedValueOnce(duplicate);
  const winner = record({ id: "winner" });
  (cases.findFirst as Mock).mockResolvedValueOnce(winner);
  const result = await createOrReuseSupportCase(
    {
      title: "Help",
      description: "Complaint",
      category: "GENERAL",
      requesterUserId: "customer",
      submitterUserId: "customer",
      clientIntakeId: "double-click",
    },
    now,
  );
  expect(result).toMatchObject({
    reused: true,
    dedupeReason: "client_intake_id",
    supportCase: { id: "winner" },
  });
  expect(cases.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { clientIntakeId: "double-click", submitterUserId: "customer" },
    }),
  );
  expect(cases.create).not.toHaveBeenCalled();
});
it("returns the original turn when a browser retries a customer reply", async () => {
  (prisma.supportCaseMessage.findUnique as Mock).mockResolvedValueOnce({
    seq: 2,
  });
  (prisma.supportCaseMessage.findMany as Mock).mockResolvedValueOnce([
    { id: "already-sent", seq: 2 },
  ]);
  const result = await appendSupportCaseTurn(
    {
      caseId: "case",
      authorUserId: "customer",
      sender: "USER",
      body: "Retry",
      clientTurnId: "turn",
      isInternal: false,
    },
    now,
  );
  expect(result).toMatchObject({ ok: true, replayed: true });
  expect(prisma.supportCaseMessage.create).not.toHaveBeenCalled();
  expect(prisma.supportCaseMessage.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { caseId: "case", seq: { gte: 2 }, isInternal: false },
    }),
  );
});
it("rejects a stale public reply instead of overwriting a concurrent resolution", async () => {
  (cases.updateMany as Mock).mockResolvedValueOnce({ count: 0 });
  const result = await appendSupportCaseTurn(
    {
      caseId: "case",
      authorUserId: "staff",
      sender: "AGENT",
      body: "Reply",
      expectedLastMessageAt: now.toISOString(),
      isInternal: false,
    },
    now,
  );
  expect(result).toMatchObject({ ok: false, status: 409 });
  expect(prisma.supportCaseMessage.create).not.toHaveBeenCalled();
  expect(cases.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ status: "OPEN", updatedAt: now }),
    }),
  );
});
it("never notifies the booking's co-presenter of a staff reply", async () => {
  mockPresenter();
  (cases.findUnique as Mock).mockResolvedValueOnce(
    record({ appointmentId: "appt-1" }),
  );
  await appendSupportCaseTurn(
    {
      caseId: "case",
      authorUserId: "staff",
      sender: "AGENT",
      body: "Reply",
      isInternal: false,
    },
    now,
  );
  const recipients = (stageBell as Mock).mock.calls[0][1].recipients;
  expect(recipients).toEqual(["customer"]);
});

const mockRecipientEmails = () => {
  (prisma.user.findMany as Mock).mockImplementation(
    async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({ id, email: `${id}@example.com` })),
  );
};

const emailed = () => (stageEmail as Mock).mock.calls.map((call) => call[0].to);

describe("case turn notification routing", () => {
  it("bells the assignee on another staff member's reply but never emails them", async () => {
    mockPresenter();
    mockRecipientEmails();
    (cases.findUnique as Mock).mockResolvedValueOnce(
      record({ appointmentId: "appt-1", assignedToId: "staff" }),
    );
    await appendSupportCaseTurn(
      {
        caseId: "case",
        authorUserId: "staff2",
        sender: "AGENT",
        body: "Reply",
        isInternal: false,
      },
      now,
    );
    const recipients = (stageBell as Mock).mock.calls[0][1].recipients;
    expect(recipients).toEqual(expect.arrayContaining(["customer", "staff"]));
    expect(recipients).not.toContain("staff2");
    expect(recipients).not.toContain("presenter");
    expect(emailed()).toEqual(["customer@example.com"]);
    expect(emailed()).not.toContain("staff2@example.com");
  });

  it("bells the assignee and emails nobody on a customer reply", async () => {
    mockPresenter();
    mockRecipientEmails();
    (cases.findUnique as Mock).mockResolvedValueOnce(
      record({ appointmentId: "appt-1", assignedToId: "staff" }),
    );
    await appendSupportCaseTurn(
      {
        caseId: "case",
        authorUserId: "customer",
        sender: "USER",
        body: "Following up",
        isInternal: false,
      },
      now,
    );
    const recipients = (stageBell as Mock).mock.calls[0][1].recipients;
    expect(recipients).toEqual(["staff"]);
    expect(emailed()).toEqual([]);
  });
});
it("never exposes internal notes or assignment details to the customer", async () => {
  (cases.findUnique as Mock).mockResolvedValueOnce(
    record({
      assignedToId: "private-staff",
      messages: [
        { id: "public", isInternal: false },
        { id: "private", isInternal: true },
      ],
      events: [{ kind: "ASSIGNED", note: "private" }],
    }),
  );
  const result = await readSupportCaseForViewer("case", {
    userId: "customer",
    role: "USER",
    isStaff: false,
  });
  expect(result?.messages).toEqual([{ id: "public", isInternal: false }]);
  expect(result).toHaveProperty("assignedToId", null);
  expect(result?.events).toEqual([]);
});
it("hides organization-owned correspondence after membership removal", async () => {
  (cases.findUnique as Mock).mockResolvedValueOnce(
    record({
      ownershipScope: "ORG_BILLING",
      organizationId: "org",
      submitterUserId: "customer",
    }),
  );
  (prisma.orgMembership.findUnique as Mock).mockResolvedValueOnce({
    role: "OWNER",
    status: "REMOVED",
  });
  expect(
    await readSupportCaseForViewer("case", {
      userId: "customer",
      role: "ORG_OPERATOR",
      isStaff: false,
    }),
  ).toBeNull();
});
it("does not reveal external complainants through a personal case read", async () => {
  (cases.findUnique as Mock).mockResolvedValueOnce(
    record({ externalRequesterEmail: "private@example.test" }),
  );
  expect(
    await readSupportCaseForViewer("case", {
      userId: "customer",
      role: "USER",
      isStaff: false,
    }),
  ).toBeNull();
});
it("reads a co-presenter nothing, and still marks the messages presenters wrote earlier", async () => {
  mockPresenter();
  const withPresenterMessage = record({
    appointmentId: "appt-1",
    messages: [
      {
        id: "m2",
        seq: 2,
        sender: "AGENT",
        body: "Presenter here",
        isInternal: false,
        metadata: { actorKind: "PRESENTER" },
        createdAt: now,
      },
    ],
  });
  (cases.findUnique as Mock)
    .mockResolvedValueOnce(withPresenterMessage)
    .mockResolvedValueOnce(withPresenterMessage);
  expect(
    await readSupportCaseForViewer("case", {
      userId: "presenter",
      role: "USER",
      isStaff: false,
    }),
  ).toBeNull();
  const own = await readSupportCaseForViewer("case", {
    userId: "customer",
    role: "USER",
    isStaff: false,
  });
  expect(own?.messages).toEqual([
    expect.objectContaining({ id: "m2", actorKind: "PRESENTER" }),
  ]);
});
it("rejects an expired CSAT without writing a rating", async () => {
  (cases.findUnique as Mock).mockResolvedValueOnce(
    record({
      status: "RESOLVED",
      resolvedAt: new Date(now.getTime() - 29 * 86_400_000),
    }),
  );
  expect(
    await submitSupportCaseCsat(
      { caseId: "case", userId: "customer", rating: 5 },
      now,
    ),
  ).toMatchObject({ ok: false, status: 400 });
  expect(cases.updateMany).not.toHaveBeenCalled();
});
it("customer waiting time cannot postpone an urgent content deadline", () => {
  const deadline = supportDeadline("INTIMATE_CONTENT", now);
  expect(
    slaStateOf(
      {
        status: "IN_PROGRESS",
        ackDueAt: now,
        acknowledgedAt: now,
        resolutionDueAt: new Date(now.getTime() + 7 * 86_400_000),
        statutoryDueAt: deadline.statutoryDueAt,
        resolvedAt: null,
        awaitingUserSinceAt: now,
        pausedSeconds: 0,
        reopenedAt: null,
      },
      new Date(now.getTime() + 3 * 3_600_000),
    ),
  ).toMatchObject({ resolutionBreached: true });
});
it("monthly reporting uses category deadlines rather than subtracting waiting time", async () => {
  (cases.findMany as Mock).mockResolvedValueOnce([
    record({
      acknowledgedAt: now,
      resolvedAt: new Date(now.getTime() + 3 * 3_600_000),
      statutoryDueAt: new Date(now.getTime() + 2 * 3_600_000),
    }),
  ]);
  expect(await supportMonthlyComplianceReport(2026, 10)).toMatchObject({
    received: 1,
    acknowledgedWithin24h: 1,
    resolvedWithinDeadline: 0,
  });
});

it("formal intake promotes an existing guided conversation into the human queue atomically", async () => {
  const guided = record({
    activeChannel: "SELF_SERVE",
    priority: "MEDIUM",
    messageSeq: 2,
  });
  (cases.findFirst as Mock).mockResolvedValueOnce(guided);
  (cases.findUnique as Mock).mockResolvedValueOnce(guided);
  (cases.findUniqueOrThrow as Mock)
    .mockResolvedValueOnce({ messageSeq: 2 })
    .mockResolvedValueOnce(guided)
    .mockResolvedValueOnce({
      ...guided,
      activeChannel: "HUMAN",
      receivedAt: now,
    });
  await createOrReuseSupportCase(
    {
      title: "Help",
      description: "Please investigate",
      category: "GENERAL",
      requesterUserId: "customer",
      submitterUserId: "customer",
      activeChannel: "HUMAN",
    },
    now,
  );
  expect(cases.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        activeChannel: "HUMAN",
        receivedAt: now,
        status: "OPEN",
      }),
    }),
  );
  expect(cases.create).not.toHaveBeenCalled();
});

it("uses the canonical absolute case link in intake emails", async () => {
  (prisma.user.findMany as Mock).mockResolvedValue([
    { id: "customer", email: "customer@example.com" },
  ]);
  await prisma.$transaction((tx) =>
    stageSupportCaseIntakeTx(
      tx,
      {
        id: "case",
        referenceNumber: "FAM-2026-000001",
        title: "Help",
        description: "Complaint",
        activeChannel: "HUMAN",
        submitterUserId: "customer",
        organizationId: null,
        ownershipScope: "PERSONAL",
        externalRequesterEmail: null,
        appointmentId: null,
        category: "GENERAL",
        issueType: null,
      },
      "USER",
    ),
  );
  const [email] = (stageEmail as Mock).mock.calls[0];
  expect(email.text.split("\n").at(-1)).toBe(supportRequestHref("c_case"));
});

const intakeCase = (overrides: Record<string, unknown> = {}) => ({
  id: "case",
  referenceNumber: "FAM-2026-000003",
  title: "Refund",
  description: "The session never started",
  activeChannel: "HUMAN" as const,
  submitterUserId: "customer",
  organizationId: null,
  ownershipScope: "PERSONAL" as const,
  externalRequesterEmail: null,
  appointmentId: null,
  category: "GENERAL" as const,
  issueType: null,
  ...overrides,
});
const receiptUrl = (caseId: string) =>
  `${getAppUrl()}/api/support/cases/${caseId}/receipt`;
const receiptRecipientIds = () =>
  (prisma.user.findMany as Mock).mock.calls
    .map(([args]) => args.where?.id?.in)
    .filter((ids): ids is string[] => Array.isArray(ids))
    .flat();

it("keeps an organization case's intake email to the reference and a link to the recorded copy", async () => {
  (prisma.user.findMany as Mock).mockResolvedValue([
    { id: "member", email: "member@example.com" },
  ]);
  (prisma.orgMembership.findMany as Mock).mockResolvedValue([
    { userId: "member", role: "BILLING_ADMIN" },
  ]);
  await prisma.$transaction((tx) =>
    stageSupportCaseIntakeTx(
      tx,
      intakeCase({
        referenceNumber: "FAM-2026-000002",
        title: "Billing",
        description: "Our invoice total is wrong",
        submitterUserId: "member",
        organizationId: "org-1",
        ownershipScope: "ORG_BILLING",
      }),
      "USER",
    ),
  );
  const [email] = (stageEmail as Mock).mock.calls[0];
  expect(email.text).not.toContain("Our invoice total is wrong");
  expect(email.text).toContain("An organization support case was received.");
  expect(email.text).toContain(receiptUrl("case"));
});

it("emails a personal complainant the reference and a link to the recorded copy, never the text", async () => {
  (prisma.user.findMany as Mock).mockResolvedValue([
    { id: "customer", email: "customer@example.com" },
  ]);
  await prisma.$transaction((tx) =>
    stageSupportCaseIntakeTx(tx, intakeCase(), "USER"),
  );
  const [email, type, opts] = (stageEmail as Mock).mock.calls[0];
  expect(type).toBe("SUPPORT_TICKET_RECEIVED");
  expect(opts.entityRef).toBe("case-created:case");
  expect(email.to).toBe("customer@example.com");
  expect(email.text).toContain("Reference: FAM-2026-000003");
  expect(email.text).toContain("copy of your complaint as we recorded it");
  expect(email.text).not.toContain("The session never started");
  expect(email.deliveryPolicy).toEqual({ userId: "customer", category: null });
  expect(email.text).toContain(receiptUrl("case"));
});

it("sends the complaint copy to the filer only, not to a presenter or to an organization admin", async () => {
  mockPresenter();
  (prisma.orgMembership.findMany as Mock).mockResolvedValue([
    { userId: "org-admin", role: "OWNER" },
  ]);
  (prisma.user.findMany as Mock).mockResolvedValue([
    { id: "member", email: "member@example.com" },
  ]);
  await prisma.$transaction((tx) =>
    stageSupportCaseIntakeTx(
      tx,
      intakeCase({
        submitterUserId: "member",
        organizationId: "org-1",
        appointmentId: "appt-1",
      }),
      "USER",
    ),
  );
  expect(receiptRecipientIds()).toEqual(["member"]);
  expect(prisma.orgMembership.findMany).not.toHaveBeenCalled();
  expect((stageEmail as Mock).mock.calls.map((call) => call[0].to)).toEqual([
    "member@example.com",
  ]);
});

it("gives a staff-opened case the case link without a complaint copy", async () => {
  (prisma.user.findMany as Mock).mockResolvedValue([
    { id: "customer", email: "customer@example.com" },
  ]);
  await prisma.$transaction((tx) =>
    stageSupportCaseIntakeTx(tx, intakeCase(), "AGENT"),
  );
  const [email] = (stageEmail as Mock).mock.calls[0];
  expect(email.text).not.toContain("copy of your complaint");
  expect(email.text).not.toContain("/receipt");
});

it("stages an appeal's receipt for the appellant only, with the copy link and no text", async () => {
  (prisma.user.findMany as Mock).mockResolvedValue([
    { id: "appellant", email: "appellant@example.com" },
  ]);
  await prisma.$transaction((tx) =>
    stageComplaintReceiptEmailsTx(
      tx,
      intakeCase({
        id: "appeal",
        description: "The decision ignored my proof",
      }),
      ["appellant"],
      "USER",
    ),
  );
  expect(receiptRecipientIds()).toEqual(["appellant"]);
  const [email] = (stageEmail as Mock).mock.calls[0];
  expect(email.text).not.toContain("The decision ignored my proof");
  expect(email.text).toContain(receiptUrl("appeal"));
});

it("stages no receipt when nobody may correspond on the case", async () => {
  await prisma.$transaction((tx) =>
    stageComplaintReceiptEmailsTx(tx, intakeCase(), [], "USER"),
  );
  expect(prisma.user.findMany).not.toHaveBeenCalled();
  expect(stageEmail).not.toHaveBeenCalled();
});
