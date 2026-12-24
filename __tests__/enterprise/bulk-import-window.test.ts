/**
 * @vitest-environment node
 */

/** A large import over several requests: every entry is issued once, and a sending stop leaves the rest not reached. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRequireOrgAccess = vi.hoisted(() => vi.fn());
const mockIssue = vi.hoisted(() => vi.fn());
const mockAttemptOne = vi.hoisted(() => vi.fn());
const mockReadStop = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (fn: (tx: unknown) => unknown) => fn({}) },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: (...a: unknown[]) => mockRequireOrgAccess(...a),
}));
vi.mock("@/lib/enterprise/invitations", async () => ({
  ...(await vi.importActual<typeof import("@/lib/enterprise/invitations")>(
    "@/lib/enterprise/invitations",
  )),
  issueInvitation: (...a: unknown[]) => mockIssue(...a),
}));
vi.mock("@/lib/email/send-to-recipients", () => ({
  attemptOne: (...a: unknown[]) => mockAttemptOne(...a),
}));
vi.mock("@/lib/email/sending-stop", () => ({
  readSendingStop: (...a: unknown[]) => mockReadStop(...a),
}));
vi.mock("@/lib/novu", () => ({ attemptTrigger: vi.fn() }));

import { POST } from "@/app/api/organizations/[orgId]/members/bulk-import/route";
import { BulkImportResponseSchema } from "@/schemas/organizations";

const ENTRY_MS = 1_500;
const IMPORT_ID = "6f1c2b9a-8e4d-4f30-92ab-45cd6f1c2b9a";
const entries = Array.from({ length: 200 }, (_, i) => ({
  email: `learner${i}@acme.test`,
  name: `Learner ${i}`,
}));

/** Pending invitations by email, as the partial unique index keeps them: one each. */
const pending = new Map<string, { id: string; token: string }>();

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-21T08:30:00Z") });
  vi.clearAllMocks();
  pending.clear();
  mockRequireOrgAccess.mockResolvedValue({
    session: { user: { id: "u-owner", name: "Priya" } },
    member: { id: "m-owner", role: "OWNER" },
    org: { id: "org-1", name: "Acme", status: "ACTIVE", canSponsor: true },
  });
  mockIssue.mockImplementation(
    async (_tx: unknown, input: { email: string }) => {
      vi.setSystemTime(Date.now() + ENTRY_MS);
      const existing = pending.get(input.email);
      const invitation = existing ?? {
        id: `inv-${pending.size}`,
        token: `tok-${pending.size}`,
      };
      pending.set(input.email, invitation);
      return {
        invitation,
        wasExisting: existing !== undefined,
        stagedBells: [],
        stagedEmail: {
          emailType: "ORG_INVITATION",
          staged: { id: `row-${invitation.id}`, idempotencyKey: "k" },
          message: { from: "f", to: input.email, subject: "s", html: "h" },
        },
        emailLimit: null,
      };
    },
  );
  mockAttemptOne.mockResolvedValue({ sent: true, stoppedBy: null });
});
afterEach(() => vi.useRealTimers());

async function post(body: unknown) {
  const res = await POST(
    new NextRequest(
      "https://app.test/api/organizations/org-1/members/bulk-import",
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ orgId: "org-1" }) },
  );
  return {
    status: res.status,
    body: BulkImportResponseSchema.parse(await res.json()),
  };
}

describe("bulk import within the edge limit", () => {
  it("a 200-row import across several requests issues every entry exactly once", async () => {
    let remaining = entries;
    let requests = 0;
    while (remaining.length > 0) {
      requests += 1;
      const { status, body } = await post({
        importId: IMPORT_ID,
        entries: remaining,
      });
      expect(status).toBe(200);
      expect(body.inFlight).toEqual([]);
      const left = new Set(body.notReached);
      remaining = remaining.filter((e) => left.has(e.email));
    }

    expect(requests).toBe(Math.ceil(200 / Math.ceil(20_000 / ENTRY_MS)));
    expect(mockIssue).toHaveBeenCalledTimes(200);
    const issuedEmails = mockIssue.mock.calls.map(([, input]) => input.email);
    expect(new Set(issuedEmails).size).toBe(200);
    expect(pending.size).toBe(200);
    expect(mockAttemptOne).toHaveBeenCalledTimes(200);
  });

  it("answers after the first window with the rest listed as not reached, none of them issued", async () => {
    const { body } = await post({ importId: IMPORT_ID, entries });

    const reached = body.results.map((r) => r.email);
    expect(body.invited).toBe(reached.length);
    expect(body.notReached).toEqual(
      entries.slice(reached.length).map((e) => e.email),
    );
    expect(mockIssue).toHaveBeenCalledTimes(reached.length);
    expect(body.results.every((r) => r.delivery === "sent")).toBe(true);
  });

  it("ends the import at a quota stop: the entry is issued, its email not sent, the rest not reached", async () => {
    const until = new Date("2026-12-22T00:00:00Z");
    mockAttemptOne
      .mockResolvedValueOnce({ sent: true, stoppedBy: null })
      .mockResolvedValueOnce({ sent: true, stoppedBy: null })
      .mockResolvedValueOnce({ sent: false, stoppedBy: "sending is stopped" });
    mockReadStop.mockResolvedValue({ reason: "DAILY_QUOTA", until });

    const { body } = await post({ importId: IMPORT_ID, entries });

    expect(body.results.map((r) => r.delivery)).toEqual([
      "sent",
      "sent",
      "not_sent",
    ]);
    expect(body.notReached).toHaveLength(197);
    expect(body.sendingStop).toEqual({
      reason: "DAILY_QUOTA",
      until: until.toISOString(),
    });
    expect(mockIssue).toHaveBeenCalledTimes(3);
  });

  it("issues each import entry with the record rule for the daily limit", async () => {
    await post({ importId: IMPORT_ID, entries: entries.slice(0, 1) });

    expect(mockIssue.mock.calls[0][1]).toMatchObject({
      role: "MEMBER",
      persona: "LEARNER",
      emailLimit: "record",
    });
  });
});
