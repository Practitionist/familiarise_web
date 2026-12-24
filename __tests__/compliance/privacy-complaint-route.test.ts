/** @vitest-environment node */
/** POST /api/compliance/grievances keeps its auth, limit and validation, and files a privacy case. */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockAuth = vi.hoisted(() => vi.fn());
const mockLimit = vi.hoisted(() => vi.fn());
const mockFile = vi.hoisted(() => vi.fn());
const mockTx = vi.hoisted(() => ({ tag: "tx" }));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: () => mockAuth(),
}));
vi.mock("@/lib/rate-limit", () => ({
  spamLimiter: { tag: "spam" },
  applyRateLimit: (...args: unknown[]) => mockLimit(...args),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx) },
}));
vi.mock("@/lib/support/create-ticket", () => ({
  createGrievanceCaseTx: (...args: unknown[]) => mockFile(...args),
}));

import { POST } from "@/app/api/compliance/grievances/route";

const file = (body: unknown) =>
  POST(
    new NextRequest("http://x/api/compliance/grievances", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
const COMPLAINT = {
  subject: "Data shared",
  description: "My email was shown to another learner.",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ session: { user: { id: "u-1" } } });
  mockLimit.mockResolvedValue(null);
  mockFile.mockResolvedValue({ referenceNumber: "FAM-2026-000042" });
});

it("answers the auth refusal, then the caller's grievance limit, before reading the body", async () => {
  const unauthorized = NextResponse.json({ error: "no" }, { status: 401 });
  mockAuth.mockResolvedValueOnce({ error: unauthorized });
  expect(await file(COMPLAINT)).toBe(unauthorized);
  expect(mockLimit).not.toHaveBeenCalled();

  const limited = NextResponse.json({ error: "slow" }, { status: 429 });
  mockLimit.mockResolvedValueOnce(limited);
  expect(await file(COMPLAINT)).toBe(limited);
  expect(mockLimit).toHaveBeenCalledWith({ tag: "spam" }, "grievance:u-1");
  expect(mockFile).not.toHaveBeenCalled();
});

it.each([
  [{ ...COMPLAINT, subject: "ab" }],
  [{ ...COMPLAINT, subject: "x".repeat(201) }],
  [{ ...COMPLAINT, description: "too short" }],
  [{ ...COMPLAINT, description: "x".repeat(5001) }],
])("refuses %j with 400 and files nothing", async (body) => {
  const res = await file(body);
  expect(res.status).toBe(400);
  expect((await res.json()).error).toEqual(expect.any(String));
  expect(mockFile).not.toHaveBeenCalled();
});

it("files the trimmed complaint as the caller's privacy case and answers with its reference", async () => {
  const res = await file({
    subject: `  ${COMPLAINT.subject} `,
    description: COMPLAINT.description,
  });
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({ referenceNumber: "FAM-2026-000042" });
  expect(mockFile).toHaveBeenCalledWith(mockTx, {
    category: "PRIVACY_COMPLAINT",
    ownerId: "u-1",
    title: COMPLAINT.subject,
    description: COMPLAINT.description,
    message: {
      authorUserId: "u-1",
      body: COMPLAINT.description,
      metadata: { origin: "privacy-complaint" },
    },
  });
});
