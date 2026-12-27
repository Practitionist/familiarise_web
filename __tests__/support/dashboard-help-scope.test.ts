/** @vitest-environment node */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "viewer" } },
    };
  }),
  requireOrgAccess: vi.fn(async function () {
    return {
      member: { status: "ACTIVE", role: "OWNER" },
    };
  }),
}));
vi.mock("../../lib/support/case-actions", () => ({
  evidenceRecipientsByAppointment: vi.fn(
    async (_db: unknown, ids: string[]) =>
      new Map(ids.map((id) => [id, [{ id: "viewer", name: "Expert" }]])),
  ),
}));
vi.mock("../../lib/support/case-access", async () => ({
  ...(await vi.importActual<typeof import("../../lib/support/case-access")>(
    "../../lib/support/case-access",
  )),
  visibleCaseAccess: vi.fn(async function () {
    return {
      where: { deletedAt: null, submitterUserId: "viewer" },
      canCorrespond: () => true,
    };
  }),
}));
vi.mock("../../lib/support/case-read", () => ({
  PLAN_TITLE_SELECT: {},
  planTitle: vi.fn(() => "Session"),
}));
vi.mock("../../lib/api/support-http", () => ({
  supportError: ({ status }: { status: number }) =>
    new Response(JSON.stringify({ error: "Invalid request" }), { status }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCaseEvidenceRequest: {
      findMany: vi.fn(async () => [
        {
          id: "evidence-1",
          prompt: "Attendance timeline",
          dueAt: new Date("2026-10-22T12:00:00Z"),
          respondedAt: null,
          cancelledAt: null,
          case: { appointmentId: "appointment-1" },
        },
      ]),
    },
    supportCase: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 42),
    },
    $transaction: vi.fn(async (fn: (tx: object) => Promise<unknown>) => fn({})),
  },
}));

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { evidenceRecipientsByAppointment } from "@/lib/support/case-actions";
import { GET as evidenceList } from "@/app/api/support/evidence/route";
import { GET as requestList } from "@/app/api/support/requests/route";

beforeEach(() => vi.clearAllMocks());

it("keeps organization evidence recipient-only and matches sponsor or delivery host", async () => {
  const response = await evidenceList(
    new NextRequest(
      "https://example.test/api/support/evidence?organizationId=org-1",
    ),
  );
  expect(response.status).toBe(200);
  expect(requireOrgAccess).toHaveBeenCalledWith("org-1", { readOnly: true });
  expect(prisma.supportCaseEvidenceRequest.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        recipientUserId: "viewer",
        case: {
          deletedAt: null,
          appointment: {
            OR: [
              { organizationId: "org-1" },
              { payments: { some: { hostOrganizationId: "org-1" } } },
            ],
          },
        },
      },
    }),
  );
  expect(await response.json()).toEqual({
    data: [expect.objectContaining({ id: "evidence-1" })],
  });
});

it("refuses organization evidence before reading requests when membership access is denied", async () => {
  vi.mocked(requireOrgAccess, { deep: true }).mockResolvedValueOnce({
    error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
  });
  const response = await evidenceList(
    new NextRequest(
      "https://example.test/api/support/evidence?organizationId=org-1",
    ),
  );
  expect(response.status).toBe(403);
  expect(prisma.supportCaseEvidenceRequest.findMany).not.toHaveBeenCalled();
});

it("hides an evidence request when the recipient no longer delivers the session", async () => {
  vi.mocked(evidenceRecipientsByAppointment, {
    deep: true,
  }).mockResolvedValueOnce(new Map([["appointment-1", []]]));
  const response = await evidenceList(
    new NextRequest("https://example.test/api/support/evidence"),
  );
  expect(await response.json()).toEqual({ data: [] });
});

it("paginates the personal inbox: personal cases plus org cases filed about the viewer", async () => {
  const response = await requestList(
    new NextRequest(
      "https://example.test/api/support/requests?ownership=personal&scope=session&status=OPEN&page=2",
    ),
  );
  expect(response.status).toBe(200);
  const where = {
    AND: [
      { deletedAt: null, submitterUserId: "viewer" },
      {
        OR: [
          { ownershipScope: "PERSONAL" },
          { requesterUserId: "viewer", NOT: { submitterUserId: "viewer" } },
        ],
      },
      { status: "OPEN" },
      { appointmentId: { not: null } },
    ],
  };
  expect(prisma.supportCase.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where, take: 20, skip: 20 }),
  );
  expect(prisma.supportCase.count).toHaveBeenCalledWith({ where });
  expect(await response.json()).toEqual({
    data: [],
    pagination: { page: 2, pageSize: 20, total: 42 },
  });
});

it("rejects an unknown status instead of silently showing a different inbox", async () => {
  const response = await requestList(
    new NextRequest(
      "https://example.test/api/support/requests?status=WAIT_FOREVER",
    ),
  );
  expect(response.status).toBe(400);
  expect(prisma.supportCase.findMany).not.toHaveBeenCalled();
});
