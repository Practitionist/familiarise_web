/**
 * @vitest-environment node
 */

/**
 * Two broadcast modes that reach no subscriber: `render` returns the message
 * as a recipient would get it and writes nothing, and `test` goes to the
 * signed-in admin's own address, read from the session, with no reason asked.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockBatchUpsert = vi.hoisted(() => vi.fn());
const mockBatchSend = vi.hoisted(() => vi.fn());
const mockDeliver = vi.hoisted(() => vi.fn());
const mockMembers = vi.hoisted(() => vi.fn());
const mockOpsLog = vi.hoisted(() =>
  vi.fn(async function (_args: { data: Record<string, unknown> }) {
    return { id: "ops_1" };
  }),
);
const mockUserFind = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    newsletterMailingListMember: {
      findMany: (...args: unknown[]) => mockMembers(...args),
    },
    consentArtifact: { findMany: async () => [] },
    emailBatchOutbox: {
      upsert: (...args: unknown[]) => mockBatchUpsert(...args),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    user: { findUnique: (...args: unknown[]) => mockUserFind(...args) },
    opsActionLog: {
      create: (args: { data: Record<string, unknown> }) => mockOpsLog(args),
    },
  },
}));
const mockRole = vi.hoisted(() => ({ current: "ADMIN" }));
vi.mock("@/lib/auth-helpers", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("@/lib/auth/backoffice-permissions")
  >("@/lib/auth/backoffice-permissions");
  return {
    requireBackofficeSurface: async (surface: "newsletter.send") =>
      hasBackofficePermission(mockRole.current as "ADMIN", surface)
        ? {
            session: {
              user: {
                id: "admin_1",
                role: mockRole.current,
                email: "admin@familiarise.test",
              },
            },
          }
        : { error: NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }) },
  };
});
vi.mock("@/lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("@/lib/email", () => ({
  SENDERS: { newsletter: "Familiarise <news@familiarise.test>" },
  getResendClient: () => ({
    batch: {
      send: async (emails: unknown[]) => {
        mockBatchSend(emails);
        return { data: { data: emails }, error: null };
      },
    },
  }),
}));
vi.mock("@/lib/email/deliver", () => ({
  deliver: (...args: unknown[]) => mockDeliver(...args),
}));
vi.mock("@/lib/email/suppression", async () => ({
  ...(await vi.importActual<typeof import("@/lib/email/suppression")>(
    "@/lib/email/suppression",
  )),
  findSuppressed: async () => new Set(),
}));
vi.mock("@/lib/email/delivery-guard", () => ({
  heldRecipientDomain: () => null,
}));
vi.mock("@/lib/retry/provider-window", () => ({
  UNSETTLED: { in: ["PENDING", "RETRY"] },
  stampFirstAttempt: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/admin/newsletter/broadcast/route";
import { NO_REASON_GIVEN } from "@/lib/backoffice/ops-action-log";
import { broadcastSendBody } from "@/lib/backoffice/people-door-bodies";

function post(body: unknown) {
  return POST(
    new NextRequest("http://localhost/api/admin/newsletter/broadcast", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
}

const sentTo = () =>
  (mockDeliver.mock.calls as [{ to: string }][]).map(([email]) => email.to);

const message = { subject: "Launch", htmlBody: "<p>Hello</p>" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  mockRole.current = "ADMIN";
  mockBatchUpsert.mockResolvedValue({ id: "batch_1" });
  mockUserFind.mockResolvedValue({ email: "Admin@Familiarise.test" });
  mockMembers.mockResolvedValue([]);
  mockDeliver.mockResolvedValue({ success: true, staged: true });
});

describe("mode: render", () => {
  it("returns the body with the footer every send appends, as JSON", async () => {
    const res = await post({ mode: "render", htmlBody: "<p>Hello</p>" });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const { html } = (await res.json()) as { html: string };
    expect(html).toContain("<p>Hello</p>");
    expect(html).toContain(
      "You received this because you subscribed to the Familiarise newsletter.",
    );
    // The copy on screen can unsubscribe no one and can run no script.
    expect(html).toContain('<a href="#"');
    expect(html).not.toContain("/api/newsletter/unsubscribe");
    expect(html.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(
      true,
    );
    expect(html).toContain("default-src 'none'");
  });

  it("mails nothing, stores no batch, reads no subscriber and writes no audit row", async () => {
    await post({ mode: "render", htmlBody: "<p>Hello</p>" });

    expect(mockBatchSend).not.toHaveBeenCalled();
    expect(mockDeliver).not.toHaveBeenCalled();
    expect(mockBatchUpsert).not.toHaveBeenCalled();
    expect(mockMembers).not.toHaveBeenCalled();
    expect(mockUserFind).not.toHaveBeenCalled();
    expect(mockOpsLog).not.toHaveBeenCalled();
  });

  it("is refused for staff", async () => {
    mockRole.current = "STAFF";

    const res = await post({ mode: "render", htmlBody: "<p>Hello</p>" });

    expect(res.status).toBe(403);
    expect(await res.json()).not.toHaveProperty("html");
    expect(mockBatchSend).not.toHaveBeenCalled();
  });

  it("refuses an empty body", async () => {
    const res = await post({ mode: "render", htmlBody: "" });

    expect(res.status).toBe(400);
  });
});

describe("mode: test", () => {
  it("goes to the session's own address with no reason, and the audit row says none was given", async () => {
    const res = await post({ mode: "test", ...message });

    expect(res.status).toBe(200);
    expect(mockUserFind).toHaveBeenCalledWith({
      where: { id: "admin_1" },
      select: { email: true },
    });
    expect(sentTo()).toEqual(["admin@familiarise.test"]);
    // One message through the delivery guard: the outbox row and its key are its own.
    expect(mockDeliver.mock.calls[0][1]).toBe("NEWSLETTER_BROADCAST");
    expect(mockBatchSend).not.toHaveBeenCalled();
    expect(mockOpsLog).toHaveBeenCalledTimes(1);
    expect(mockOpsLog.mock.calls[0]?.[0].data).toMatchObject({
      actorUserId: "admin_1",
      action: "newsletter.broadcast",
      reason: NO_REASON_GIVEN,
      after: { mode: "test", sent: 1 },
    });
  });

  it("never sends to an address the body supplies", async () => {
    const res = await post({
      mode: "test",
      ...message,
      to: "victim@example.com",
      email: "victim@example.com",
      recipients: ["victim@example.com"],
      audience: { tags: ["beta"] },
    });

    expect(res.status).toBe(200);
    expect(sentTo()).toEqual(["admin@familiarise.test"]);
    expect(mockMembers).not.toHaveBeenCalled();
  });

  it("keeps a reason that is given, and still refuses one that is too short", async () => {
    await post({ mode: "test", ...message, reason: "Checking the footer" });
    expect(mockOpsLog.mock.calls[0]?.[0].data.reason).toBe(
      "Checking the footer",
    );

    const res = await post({ mode: "test", ...message, reason: "x" });
    expect(res.status).toBe(400);
  });

  it("is what the screen's Send test to me posts", async () => {
    const body = broadcastSendBody({
      mode: "test",
      ...message,
      audience: { tags: ["beta"] },
      warmupLimit: 50,
    });
    expect(body).toEqual({ mode: "test", ...message });

    expect((await post(body)).status).toBe(200);
  });

  it("is refused for staff, with or without a reason", async () => {
    mockRole.current = "STAFF";

    expect((await post({ mode: "test", ...message })).status).toBe(403);
    expect(mockDeliver).not.toHaveBeenCalled();
  });
});

describe("a send to the list", () => {
  it.each(["warmup", "all"] as const)(
    "still needs a reason in %s mode",
    async (mode) => {
      const res = await post({ mode, limit: 2, ...message });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "INVALID_BODY" });
      expect(mockMembers).not.toHaveBeenCalled();
      expect(mockBatchSend).not.toHaveBeenCalled();
      expect(mockOpsLog).not.toHaveBeenCalled();
    },
  );
});
