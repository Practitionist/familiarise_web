/** @vitest-environment node */

/**
 * The inbox batch route runs the single-case write once per case: every case
 * answers with its own outcome, and a refusal or a failure never stops the rest.
 */

import { beforeEach, expect, it, vi } from "vitest";
const ASSIGNEE_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const mockGate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: (surface: string) => mockGate(surface),
}));
vi.mock("../../lib/support/case-patch", () => ({
  __esModule: true,
  patchCaseAndNotify: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { supportCase: { findMany: vi.fn() } },
}));

import { NextRequest, NextResponse } from "next/server";

import prisma from "../../lib/prisma";
import { POST } from "../../app/api/staff/support-inbox/batch/route";
import { reportSentryError } from "../../lib/observability/report";
import { patchCaseAndNotify } from "../../lib/support/case-patch";

const db = vi.mocked(prisma, { deep: true });
const patch = vi.mocked(patchCaseAndNotify, { deep: true });

const id = (n: number) =>
  `0193a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, "0")}`;
const UPDATED = new Date("2026-12-09T09:00:00.000Z");
const row = (n: number) => ({
  id: id(n),
  referenceNumber: `FAM-2026-00000${n}`,
  updatedAt: UPDATED,
});

const post = (body: unknown) =>
  POST(
    new NextRequest("https://test/api/staff/support-inbox/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockGate.mockResolvedValue({
    session: {
      user: { id: "op-1", role: "STAFF" },
      session: { createdAt: new Date() },
    },
  });
});

it("reports each case's own refusal and carries on past a failure", async () => {
  db.supportCase.findMany.mockResolvedValue([row(1), row(2), row(3)] as never);
  patch.mockImplementation((async (input: { caseId: string }) => {
    if (input.caseId === id(2))
      return {
        ok: false,
        status: 400,
        code: "CASE_CLOSED",
        error:
          "This case is closed, so assignee and priority cannot change until it is reopened.",
      };
    if (input.caseId === id(3)) throw new Error("connection lost");
    return {
      ok: true,
      previousStatus: "OPEN",
      supportCase: { id: input.caseId },
    };
  }) as never);

  const response = await post({
    ids: [id(1), id(2), id(3), id(4)],
    action: { type: "assign", assignedToId: ASSIGNEE_ID },
  });

  expect(response.status).toBe(200);
  const { results } = (await response.json()) as {
    results: {
      id: string;
      ok: boolean;
      error?: string;
      reference: string | null;
    }[];
  };
  expect(results.map((r) => [r.id, r.ok])).toEqual([
    [id(1), true],
    [id(2), false],
    [id(3), false],
    [id(4), false],
  ]);
  expect(results[1].error).toBe(
    "This case is closed, so assignee and priority cannot change until it is reopened.",
  );
  expect(results[1].reference).toBe("FAM-2026-000002");
  expect(results[3].error).toBe("This case no longer exists.");
  // The case after the refusal and the one after the failure were still attempted.
  expect(patch.mock.calls.map(([input]) => input.caseId)).toEqual([
    id(1),
    id(2),
    id(3),
  ]);
  // One report for the request, not one per case.
  expect(reportSentryError).toHaveBeenCalledTimes(1);
});

it("sends each case through the single-case write with its own version and the actor's grant", async () => {
  db.supportCase.findMany.mockResolvedValue([row(1), row(2)] as never);
  patch.mockResolvedValue({
    ok: true,
    previousStatus: "OPEN",
    supportCase: {},
  } as never);

  await post({
    ids: [id(1), id(2), id(1)],
    action: { type: "close", reason: "Spam from the same sender" },
  });

  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[0]).toEqual([
    {
      caseId: id(1),
      actorId: "op-1",
      expectedUpdatedAt: UPDATED.toISOString(),
      status: "CLOSED",
      note: "Spam from the same sender",
    },
    { actorRole: "STAFF", freshSession: true },
  ]);
});

it("maps assign and priority onto the fields the case update takes", async () => {
  db.supportCase.findMany.mockResolvedValue([row(1)] as never);
  patch.mockResolvedValue({
    ok: true,
    previousStatus: "OPEN",
    supportCase: {},
  } as never);
  await post({ ids: [id(1)], action: { type: "assign", assignedToId: null } });
  await post({
    ids: [id(1)],
    action: { type: "priority", priority: "URGENT" },
  });
  expect(patch.mock.calls[0][0]).toMatchObject({ assignedToId: null });
  expect(patch.mock.calls[1][0]).toMatchObject({ priority: "URGENT" });
});

it("refuses more than 25 cases, a malformed id and a close without a reason", async () => {
  const many = Array.from({ length: 26 }, (_, n) => id(n));
  const assign = { type: "assign", assignedToId: ASSIGNEE_ID };
  expect((await post({ ids: many, action: assign })).status).toBe(400);
  expect((await post({ ids: ["not an id"], action: assign })).status).toBe(400);
  expect((await post({ ids: [], action: assign })).status).toBe(400);
  expect(
    (await post({ ids: [id(1)], action: { type: "close", reason: " " } }))
      .status,
  ).toBe(400);
  expect(db.supportCase.findMany).not.toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
});

it("is gated on the surface the single-case update uses", async () => {
  mockGate.mockResolvedValue({
    error: NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
  });
  const response = await post({
    ids: [id(1)],
    action: { type: "assign", assignedToId: ASSIGNEE_ID },
  });
  expect(response.status).toBe(403);
  expect(mockGate).toHaveBeenCalledWith("tickets.manage");
  expect(patch).not.toHaveBeenCalled();
});
