/** @jest-environment node */
const mockCaptureException = jest.fn();
const mockCaptureMessage = jest.fn();
jest.mock("@sentry/core", () => jest.requireMock("@sentry/nextjs"));
jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));
jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: jest.fn(),
}));
jest.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  isPrivileged: jest.fn(),
  requireApiAuth: jest.fn(),
  requireBackofficeSurface: jest.fn(),
}));
jest.mock("../../lib/auth/org-permissions", () => ({
  __esModule: true,
  hasOrgPermission: jest.fn(),
}));
jest.mock("../../lib/data/appointment-detail", () => ({
  __esModule: true,
  readAppointmentDetail: jest.fn(),
  canAccessAppointment: jest.fn(),
}));
jest.mock("../../lib/api/appointment-access", () => ({
  __esModule: true,
  ...jest.requireActual("../../lib/api/appointment-access"),
  authorizeAppointment: jest.fn(),
}));
jest.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  spamLimiter: { id: "spamLimiter" },
  supportTurnLimiter: { id: "supportTurnLimiter" },
  applyRateLimit: jest.fn(async () => null),
}));
jest.mock("../../lib/support/service", () => ({
  __esModule: true,
  runSupportTurn: jest.fn(),
  ORG_PARTY_CATEGORIES: new Set(["ORG_ADMIN_DISPUTE", "SPONSORSHIP_BILLING"]),
}));
jest.mock("../../lib/support/context", () => ({
  __esModule: true,
  buildSupportContext: jest.fn(),
}));
jest.mock("../../lib/support/case-service", () => ({
  __esModule: true,
  ...jest.requireActual("../../lib/support/case-service"),
  appendSupportCaseTurn: jest.fn(),
  readSupportCaseForViewer: jest.fn(),
  patchSupportCaseLifecycle: jest.fn(),
  latestCaseDecisionTx: jest.fn(),
}));
jest.mock("../../lib/support/case-access", () => ({
  __esModule: true,
  canCorrespondOnCase: jest.fn(async () => true),
  caseCorrespondentIds: jest.fn(async () => []),
  caseThreadPartyIds: jest.fn(async () => []),
}));
jest.mock("../../lib/novu", () => ({
  __esModule: true,
  notifySupportTicketUpdate: jest.fn(async () => ({ staged: { id: "bell" } })),
}));
jest.mock("../../lib/novu/stage-bell", () => ({
  __esModule: true,
  stageBell: jest.fn(async () => null),
}));
jest.mock("../../lib/support/reference", () => ({
  __esModule: true,
  allocateTicketReference: jest.fn(async () => "FAM-2026-000099"),
}));
jest.mock("../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: jest.fn(async () => undefined),
}));
jest.mock("../../lib/email/senders/people", () => ({
  __esModule: true,
  stageSupportTicketUpdateEmail: jest.fn(async () => []),
}));
jest.mock("../../lib/prisma", () => {
  const db = {
    supportCase: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    supportCaseDecision: { findUnique: jest.fn() },
    supportCaseEvidenceRequest: { findFirst: jest.fn() },
    user: { findMany: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((fn: (tx: typeof db) => unknown) =>
    fn(db),
  );
  return { __esModule: true, default: db };
});

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import {
  requireApiAuth,
  requireBackofficeSurface,
} from "../../lib/auth-helpers";
import { authorizeAppointment } from "../../lib/api/appointment-access";
import { runSupportTurn } from "../../lib/support/service";
import {
  appendSupportCaseTurn,
  latestCaseDecisionTx,
  patchSupportCaseLifecycle,
  readSupportCaseForViewer,
} from "../../lib/support/case-service";
import { CaseConflictError } from "../../lib/support/case-transitions";
import {
  canCorrespondOnCase,
  caseThreadPartyIds,
} from "../../lib/support/case-access";
import { stageBell } from "../../lib/novu/stage-bell";
import { notifySupportTicketUpdate } from "../../lib/novu";
import { stageSupportTicketUpdateEmail } from "../../lib/email/senders/people";
import { POST as postMessage } from "../../app/api/support/cases/[caseId]/messages/route";
import { PATCH as patchCase } from "../../app/api/support/cases/[caseId]/route";
import { POST as postTurn } from "../../app/api/appointments/[appointmentId]/support/route";
import { POST as postAppeal } from "../../app/api/support/appeals/route";

const db = jest.mocked(prisma, { shallow: false });
const signedIn = (role: string) => ({
  session: {
    user: { id: role === "LEARNER" ? "customer" : "staff", role },
    session: { createdAt: new Date(0) },
  },
});
const json = (url: string, method: string, body: unknown) =>
  new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const caseParams = {
  params: Promise.resolve({ caseId: "0193a8b2-0000-7000-8000-000000000011" }),
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(requireApiAuth).mockResolvedValue(signedIn("LEARNER") as never);
  jest.mocked(readSupportCaseForViewer).mockResolvedValue({
    id: "0193a8b2-0000-7000-8000-000000000011",
    filedByOrganizationNotice: false,
  } as never);
  jest.mocked(appendSupportCaseTurn).mockResolvedValue({
    ok: true,
    replayed: false,
    messages: [],
  } as never);
});

describe("POST /api/support/cases/[caseId]/messages", () => {
  it("passes the customer's reopen request through", async () => {
    const res = await postMessage(
      json(
        "http://test/api/support/cases/0193a8b2-0000-7000-8000-000000000011/messages",
        "POST",
        {
          body: "Still broken",
          reopen: true,
        },
      ),
      caseParams,
    );
    expect(res.status).toBe(201);
    expect(appendSupportCaseTurn).toHaveBeenCalledWith(
      expect.objectContaining({ sender: "USER", reopen: true }),
    );
  });

  it("never lets an operator reopen through a reply", async () => {
    jest.mocked(requireApiAuth).mockResolvedValue(signedIn("STAFF") as never);
    await postMessage(
      json(
        "http://test/api/support/cases/0193a8b2-0000-7000-8000-000000000011/messages",
        "POST",
        {
          body: "Following up",
          reopen: true,
        },
      ),
      caseParams,
    );
    expect(appendSupportCaseTurn).toHaveBeenCalledWith(
      expect.objectContaining({ sender: "AGENT", reopen: undefined }),
    );
  });

  it("returns a refused reopen with its appeal deadline and no Sentry event", async () => {
    jest.mocked(appendSupportCaseTurn).mockResolvedValue({
      ok: false,
      status: 409,
      code: "CASE_DECIDED",
      error: "This request has a decision.",
      appealUntil: "2026-10-25T00:00:00.000Z",
      decisionId: "decision-1",
    } as never);
    const res = await postMessage(
      json(
        "http://test/api/support/cases/0193a8b2-0000-7000-8000-000000000011/messages",
        "POST",
        {
          body: "Still broken",
          reopen: true,
        },
      ),
      caseParams,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: "CASE_DECIDED",
      error: "This request has a decision.",
      appealUntil: "2026-10-25T00:00:00.000Z",
      decisionId: "decision-1",
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/support/cases/[caseId]", () => {
  beforeEach(() => {
    jest
      .mocked(requireBackofficeSurface)
      .mockResolvedValue(signedIn("STAFF") as never);
  });
  const patch = (body: Record<string, unknown>) =>
    patchCase(
      json(
        "http://test/api/support/cases/0193a8b2-0000-7000-8000-000000000011",
        "PATCH",
        {
          expectedUpdatedAt: "2026-10-20T00:00:00.000Z",
          ...body,
        },
      ),
      caseParams,
    );

  it("refuses a legal hold from staff", async () => {
    const res = await patch({ legalHold: true });
    expect(res.status).toBe(403);
    expect(patchSupportCaseLifecycle).not.toHaveBeenCalled();
  });

  it("lets an admin place a legal hold", async () => {
    jest
      .mocked(requireBackofficeSurface)
      .mockResolvedValue(signedIn("ADMIN") as never);
    jest.mocked(patchSupportCaseLifecycle).mockResolvedValue({
      ok: true,
      previousStatus: "CLOSED",
      supportCase: {
        id: "0193a8b2-0000-7000-8000-000000000011",
        status: "CLOSED",
      },
    } as never);
    const res = await patch({ legalHold: true });
    expect(res.status).toBe(200);
    expect(patchSupportCaseLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ legalHold: true, actorId: "staff" }),
      expect.any(Date),
      { actorRole: "ADMIN", freshSession: false },
    );
  });

  it("names the open case a reopen collided with", async () => {
    jest.mocked(patchSupportCaseLifecycle).mockResolvedValue({
      ok: false,
      status: 409,
      code: "OPEN_CASE_EXISTS",
      error: "There's already an open request about this.",
      existingCase: {
        id: "newer",
        referenceNumber: "FAM-2",
        caseKey: "c_newer",
      },
    } as never);
    const res = await patch({ status: "OPEN" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "OPEN_CASE_EXISTS",
      existingCase: { caseKey: "c_newer" },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it("notifies presenters of a status change without leaking resolution or refund text", async () => {
    jest
      .mocked(caseThreadPartyIds)
      .mockResolvedValue(["customer", "presenter"]);
    db.supportCase.findUnique.mockResolvedValue({
      id: "0193a8b2-0000-7000-8000-000000000011",
      referenceNumber: "FAM-1",
      title: "Help",
      ownershipScope: "PERSONAL",
      externalRequesterEmail: null,
    } as never);
    jest.mocked(patchSupportCaseLifecycle).mockResolvedValue({
      ok: true,
      previousStatus: "OPEN",
      supportCase: {
        id: "0193a8b2-0000-7000-8000-000000000011",
        referenceNumber: "FAM-1",
        title: "Help",
        status: "RESOLVED",
        submitterUserId: "customer",
        organizationId: null,
        updatedAt: new Date("2026-10-20T00:00:00.000Z"),
        resolutionNotes: "Refund of 5000 paise approved",
        refundAmount: 5000,
      },
    } as never);

    const res = await patch({ status: "RESOLVED" });
    expect(res.status).toBe(200);
    expect(caseThreadPartyIds).toHaveBeenCalled();
    expect(notifySupportTicketUpdate).toHaveBeenCalledTimes(2);
    expect(stageSupportTicketUpdateEmail).toHaveBeenCalledTimes(2);
    const recipientIds = jest
      .mocked(notifySupportTicketUpdate)
      .mock.calls.map((call) => call[0]);
    expect(recipientIds).toEqual(["customer", "presenter"]);
    for (const [, payload] of jest.mocked(notifySupportTicketUpdate).mock
      .calls) {
      expect(Object.keys(payload).sort()).toEqual([
        "dashboardUrl",
        "organizationId",
        "reference",
        "scope",
        "status",
        "statusCode",
        "ticketId",
        "ticketTitle",
      ]);
      expect(payload).toMatchObject({
        ticketId: "0193a8b2-0000-7000-8000-000000000011",
        reference: "FAM-1",
        ticketTitle: "Help",
        status: "resolved",
        statusCode: "RESOLVED",
      });
      expect(JSON.stringify(payload)).not.toContain("Refund");
      expect(JSON.stringify(payload)).not.toContain("5000");
      expect(JSON.stringify(payload)).not.toContain("Refund of");
    }
    for (const [, email] of jest.mocked(stageSupportTicketUpdateEmail).mock
      .calls) {
      expect(email).toMatchObject({
        ticketId: "0193a8b2-0000-7000-8000-000000000011",
        reference: "FAM-1",
        statusLabel: "resolved",
        statusCode: "RESOLVED",
        ticketUrl: expect.any(String),
      });
      expect(email).toMatchObject({ title: "Help" });
      expect(JSON.stringify(email)).not.toContain("Refund");
      expect(JSON.stringify(email)).not.toContain("5000");
      expect(email).not.toHaveProperty("resolutionNotes");
      expect(email).not.toHaveProperty("refundAmount");
    }
  });
});

describe("POST /api/appointments/[appointmentId]/support", () => {
  it("returns a lifecycle conflict as a plain 409", async () => {
    jest.mocked(authorizeAppointment).mockResolvedValue({
      userId: "customer",
      isOrgParty: false,
    } as never);
    jest.mocked(runSupportTurn).mockRejectedValue(
      new CaseConflictError({
        code: "REOPEN_WINDOW_EXPIRED",
        error: "Resolved more than 14 days ago.",
      }),
    );
    const res = await postTurn(
      json("http://test/api/appointments/appt-1/support", "POST", {
        userMessage: "Still broken",
        reopen: true,
      }),
      { params: Promise.resolve({ appointmentId: "appt-1" }) },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: "REOPEN_WINDOW_EXPIRED",
      error: "Resolved more than 14 days ago.",
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(runSupportTurn).toHaveBeenCalledWith(
      "appt-1",
      "customer",
      expect.objectContaining({ reopen: true }),
    );
  });

  it("requires a message with a reopen", async () => {
    jest.mocked(authorizeAppointment).mockResolvedValue({
      userId: "customer",
      isOrgParty: false,
    } as never);
    const res = await postTurn(
      json("http://test/api/appointments/appt-1/support", "POST", {
        category: "OTHER",
        reopen: true,
      }),
      { params: Promise.resolve({ appointmentId: "appt-1" }) },
    );
    expect(res.status).toBe(400);
    expect(runSupportTurn).not.toHaveBeenCalled();
  });
});

describe("POST /api/support/appeals", () => {
  it("refuses an appeal of a superseded decision and names the one in force", async () => {
    db.supportCase.findFirst.mockResolvedValue(null);
    db.supportCaseDecision.findUnique.mockResolvedValue({
      id: "decision-1",
      caseId: "0193a8b2-0000-7000-8000-000000000011",
      decidedById: "staff",
      appealUntil: new Date(Date.now() + 86_400_000),
      case: {
        id: "0193a8b2-0000-7000-8000-000000000011",
        organizationId: null,
        ownershipScope: "PERSONAL",
        appealOfDecisionId: null,
        appealOfModerationActionId: null,
      },
      supersededBy: { id: "decision-2" },
    } as never);
    jest
      .mocked(latestCaseDecisionTx)
      .mockResolvedValue({ id: "decision-3" } as never);
    const res = await postAppeal(
      json("http://test/api/support/appeals", "POST", {
        decisionId: "decision-1",
        reason: "The expert never joined.",
        clientIntakeId: "intake-1",
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "DECISION_SUPERSEDED",
      latestDecisionId: "decision-3",
    });
  });

  it("lets a collaborator asked for evidence appeal a conduct-removal decision as a personal case, and tells every operator, the original decider included", async () => {
    jest.mocked(requireApiAuth).mockResolvedValue({
      session: { user: { id: "presenter", role: "USER" } },
    } as never);
    jest.mocked(canCorrespondOnCase).mockResolvedValueOnce(false);
    db.supportCase.findFirst.mockResolvedValue(null);
    db.supportCaseDecision.findUnique.mockResolvedValue({
      id: "removal-decision",
      caseId: "removal-case",
      decidedById: "admin",
      appealUntil: new Date(Date.now() + 86_400_000),
      case: {
        id: "removal-case",
        category: "CONDUCT_REMOVAL",
        organizationId: "org-1",
        ownershipScope: "PERSONAL",
        appealOfDecisionId: null,
        appealOfModerationActionId: null,
      },
      supersededBy: null,
    } as never);
    db.supportCaseEvidenceRequest.findFirst.mockResolvedValue({
      id: "evidence-1",
    } as never);
    db.supportCase.create.mockImplementation((async (args: {
      data: Record<string, unknown>;
    }) => ({
      id: "appeal-case",
      status: "OPEN",
      title: "Appeal of a platform decision",
      ...args.data,
    })) as never);
    db.user.findMany.mockResolvedValue([{ id: "admin" }] as never);

    const res = await postAppeal(
      json("http://test/api/support/appeals", "POST", {
        decisionId: "removal-decision",
        reason: "The learner was disrupting the class.",
        clientIntakeId: "intake-presenter",
      }),
    );

    expect(res.status).toBe(201);
    expect(db.supportCase.create.mock.calls[0][0].data).toMatchObject({
      submitterUserId: "presenter",
      requesterUserId: "presenter",
      ownershipScope: "PERSONAL",
      organizationId: null,
      appealOfDecisionId: "removal-decision",
    });
    expect(db.user.findMany).toHaveBeenCalledWith({
      where: { role: { in: ["STAFF", "ADMIN"] }, banned: false },
      select: { id: true },
    });
    expect(jest.mocked(stageBell).mock.calls[0][1]).toMatchObject({
      recipients: ["admin"],
      payload: { status: "Appeal review needed" },
    });
  });
});
