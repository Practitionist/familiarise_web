import { beforeEach, describe, expect, it, vi } from "vitest";

const { findFirst, canCorrespond } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  canCorrespond: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  default: { supportCase: { findFirst } },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "customer", role: "LEARNER" } },
  }),
}));
vi.mock("@/lib/support/case-access", () => ({
  canCorrespondOnCase: canCorrespond,
}));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/support/cases/[caseId]/receipt/route";

const caseId = "0193a8b2-0000-7000-8000-000000000023";
const read = () =>
  GET(new NextRequest(`http://test/api/support/cases/${caseId}/receipt`), {
    params: Promise.resolve({ caseId }),
  });

describe("the copy of a complaint", () => {
  beforeEach(() => {
    findFirst.mockResolvedValue({
      id: caseId,
      referenceNumber: "FAM-2026-000003",
      title: "Refund",
      description: "Summary",
      createdAt: new Date("2026-12-30T10:00:00Z"),
      messages: [
        {
          body: "The session never started.\nPlease refund it.",
          createdAt: new Date("2026-12-30T10:00:05Z"),
        },
      ],
    });
  });

  it("is a text file with the reference, the time and the words as written", async () => {
    canCorrespond.mockResolvedValue(true);
    const response = await read();
    expect(response.headers.get("Content-Type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="FAM-2026-000003.txt"',
    );
    expect(await response.text()).toBe(
      "Reference: FAM-2026-000003\nReceived: 2026-12-30T10:00:05.000Z\nSubject: Refund\n\nThe session never started.\nPlease refund it.\n",
    );
  });

  it("is not found for someone who may not correspond on the case", async () => {
    canCorrespond.mockResolvedValue(false);
    expect((await read()).status).toBe(404);
  });
});
