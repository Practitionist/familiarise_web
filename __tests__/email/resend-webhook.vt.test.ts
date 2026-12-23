/**
 * @vitest-environment node
 */

/**
 * The Resend webhook receiver. Pins: an unverifiable signature stores
 * nothing, a redelivered svix id is a 200 no-op, a Permanent bounce and a
 * complaint suppress the address and settle its newsletter row (a complaint also
 * withdraws its consent), and a Transient bounce only stores the event.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockVerify = vi.hoisted(() => vi.fn());
const mockEventCreate = vi.hoisted(() => vi.fn());
const mockSuppressionUpsert = vi.hoisted(() => vi.fn());
const mockNewsletterUpdateMany = vi.hoisted(() => vi.fn());
const mockNewsletterLock = vi.hoisted(() => vi.fn());
const mockConsentUpdateMany = vi.hoisted(() => vi.fn());
const mockRecordSystemErrorSafe = vi.hoisted(() => vi.fn());

vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(function () {
    return {
      webhooks: { verify: (...args: unknown[]) => mockVerify(...args) },
    };
  }),
}));

vi.mock("../../lib/prisma", () => {
  const tx = {
    emailEvent: { create: (...args: unknown[]) => mockEventCreate(...args) },
    // No event here is about an erasure's completion notice.
    emailOutbox: { findFirst: async () => null },
    emailSuppression: {
      upsert: (...args: unknown[]) => mockSuppressionUpsert(...args),
    },
    newsletterMailingListMember: {
      updateMany: (...args: unknown[]) => mockNewsletterUpdateMany(...args),
      updateManyAndReturn: (...args: unknown[]) => mockNewsletterLock(...args),
    },
    consentArtifact: {
      findMany: async () => [],
      updateMany: (...args: unknown[]) => mockConsentUpdateMany(...args),
    },
  };
  return {
    __esModule: true,
    default: {
      ...tx,
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    },
  };
});

vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: (...args: unknown[]) =>
    mockRecordSystemErrorSafe(...args),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/webhooks/resend/route";

function request(body: unknown) {
  return new NextRequest("http://localhost/api/webhooks/resend", {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      "svix-id": "msg_1",
      "svix-timestamp": "1726400000",
      "svix-signature": "v1,abc",
    },
  });
}

function event(type: string, extra: Record<string, unknown> = {}) {
  return {
    type,
    created_at: "2026-09-15T10:00:00Z",
    data: {
      email_id: "re-1",
      to: ["Bouncy@Example.com"],
      from: "Familiarise <onboarding@mail.familiarisenow.com>",
      subject: "Hello",
      created_at: "2026-09-15T09:59:00Z",
      ...extra,
    },
  };
}

beforeEach(() => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.RESEND_WEBHOOK_SECRET = "whsec_test";
  mockEventCreate.mockResolvedValue({ id: "ev-1" });
  mockSuppressionUpsert.mockResolvedValue({});
  mockNewsletterUpdateMany.mockResolvedValue({ count: 1 });
  mockNewsletterLock.mockResolvedValue([]);
  mockConsentUpdateMany.mockResolvedValue({ count: 1 });
  mockRecordSystemErrorSafe.mockResolvedValue(undefined);
});
afterEach(() => vi.clearAllMocks());

describe("POST /api/webhooks/resend", () => {
  it("answers 401 and stores nothing when the signature does not verify", async () => {
    mockVerify.mockImplementation(() => {
      throw new Error("No matching signature found");
    });

    const res = await POST(request(event("email.delivered")));

    expect(res.status).toBe(401);
    expect(mockEventCreate).not.toHaveBeenCalled();
  });

  it("verifies and processes webhooks even when RESEND_API_KEY is unset", async () => {
    delete process.env.RESEND_API_KEY;
    const payload = event("email.delivered");
    mockVerify.mockReturnValue(payload);

    const res = await POST(request(payload));

    expect(res.status).toBe(200);
    expect(mockEventCreate).toHaveBeenCalledTimes(1);
  });

  it("answers 200 duplicate on a redelivered svix id without touching suppression", async () => {
    const payload = event("email.bounced", { bounce: { type: "Permanent" } });
    mockVerify.mockReturnValue(payload);
    mockEventCreate.mockRejectedValue({ code: "P2002" });

    const res = await POST(request(payload));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, duplicate: true });
    expect(mockSuppressionUpsert).not.toHaveBeenCalled();
    expect(mockNewsletterUpdateMany).not.toHaveBeenCalled();
  });

  it("returns 500 on transient DB errors inside transaction so Resend retries atomically", async () => {
    const payload = event("email.bounced", { bounce: { type: "Permanent" } });
    mockVerify.mockReturnValue(payload);
    mockSuppressionUpsert.mockRejectedValueOnce(new Error("deadlock detected"));

    const res = await POST(request(payload));

    expect(res.status).toBe(500);
  });

  it("suppresses all recipients of a multi-recipient Permanent bounce and updates newsletter rows", async () => {
    const payload = event("email.bounced", {
      to: ["First@Example.com", "Second@Example.com"],
      bounce: { type: "Permanent", subType: "General", message: "gone" },
    });
    mockVerify.mockReturnValue(payload);

    const res = await POST(request(payload));

    expect(res.status).toBe(200);
    expect(mockEventCreate.mock.calls[0][0].data).toMatchObject({
      svixId: "msg_1",
      resendId: "re-1",
      type: "email.bounced",
      recipient: "first@example.com",
    });
    expect(mockSuppressionUpsert).toHaveBeenCalledTimes(2);
    expect(mockSuppressionUpsert).toHaveBeenCalledWith({
      where: { email: "first@example.com" },
      create: {
        email: "first@example.com",
        reason: "HARD_BOUNCE",
        sourceEventId: "ev-1",
      },
      update: {},
    });
    expect(mockSuppressionUpsert).toHaveBeenCalledWith({
      where: { email: "second@example.com" },
      create: {
        email: "second@example.com",
        reason: "HARD_BOUNCE",
        sourceEventId: "ev-1",
      },
      update: {},
    });
    expect(mockNewsletterUpdateMany).toHaveBeenCalledWith({
      where: {
        email: { in: ["first@example.com", "second@example.com"] },
        status: { in: ["PENDING", "SUBSCRIBED"] },
      },
      data: { status: "BOUNCED" },
    });
  });

  it("stores a Transient bounce as an event only", async () => {
    const payload = event("email.bounced", {
      bounce: { type: "Transient", subType: "MailboxFull", message: "full" },
    });
    mockVerify.mockReturnValue(payload);

    const res = await POST(request(payload));

    expect(res.status).toBe(200);
    expect(mockEventCreate).toHaveBeenCalledTimes(1);
    expect(mockSuppressionUpsert).not.toHaveBeenCalled();
    expect(mockNewsletterUpdateMany).not.toHaveBeenCalled();
  });

  it("suppresses a complaint as COMPLAINT, unsubscribes the row and withdraws its consent", async () => {
    const payload = event("email.complained");
    mockVerify.mockReturnValue(payload);
    mockNewsletterLock.mockResolvedValue([
      { email: "reader@example.com", userId: null },
    ]);

    const res = await POST(request(payload));

    expect(res.status).toBe(200);
    expect(mockSuppressionUpsert.mock.calls[0][0].create).toMatchObject({
      reason: "COMPLAINT",
    });
    const update = mockNewsletterUpdateMany.mock.calls[0][0];
    expect(update.data.status).toBe("UNSUBSCRIBED");
    expect(update.data.unsubscribedAt).toBeInstanceOf(Date);
    expect(mockConsentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          subjectPseudonymousId: expect.any(String),
        }),
        data: expect.objectContaining({ withdrawnAt: expect.any(Date) }),
      }),
    );
  });

  it("withdraws the consent of an already BOUNCED row on a complaint", async () => {
    const payload = event("email.complained");
    mockVerify.mockReturnValue(payload);
    mockNewsletterLock.mockResolvedValue([
      { email: "reader@example.com", userId: null, consentSubjectId: "subj_1" },
    ]);

    await POST(request(payload));

    expect(mockNewsletterLock.mock.calls[0][0].where).not.toHaveProperty(
      "status",
    );
    expect(mockConsentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ subjectPseudonymousId: "subj_1" }),
      }),
    );
  });

  it("withdraws with the linkage read after the row lock, before any consent write", async () => {
    const payload = event("email.complained");
    mockVerify.mockReturnValue(payload);
    mockNewsletterLock.mockResolvedValue([
      { email: "reader@example.com", userId: "user_1", consentSubjectId: null },
    ]);

    await POST(request(payload));

    expect(mockNewsletterLock.mock.calls[0][0]).toMatchObject({
      data: { updatedAt: expect.any(Date) },
    });
    expect(mockConsentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: "user_1" }),
      }),
    );
    expect(mockNewsletterLock.mock.invocationCallOrder[0]).toBeLessThan(
      mockConsentUpdateMany.mock.invocationCallOrder[0],
    );
  });

  it("handles email.suppressed pre-send suppression events", async () => {
    const suppressed = event("email.suppressed", {
      to: ["Blocked@Example.com"],
    });
    mockVerify.mockReturnValue(suppressed);

    const res = await POST(request(suppressed));

    expect(res.status).toBe(200);
    expect(mockSuppressionUpsert).toHaveBeenCalledWith({
      where: { email: "blocked@example.com" },
      create: {
        email: "blocked@example.com",
        reason: "MANUAL",
        sourceEventId: "ev-1",
      },
      update: {},
    });
    expect(mockNewsletterUpdateMany).toHaveBeenCalledWith({
      where: {
        email: "blocked@example.com",
        status: { in: ["PENDING", "SUBSCRIBED"] },
      },
      data: { status: "BOUNCED" },
    });
  });

  it("handles contact.updated (unsubscribed) and degraded domain.updated events", async () => {
    const contactUnsub = {
      type: "contact.updated",
      created_at: "2026-09-15T10:00:00Z",
      data: { email: "Unsub@Example.com", unsubscribed: true },
    };
    mockVerify.mockReturnValue(contactUnsub);
    mockNewsletterLock.mockResolvedValue([
      { email: "unsub@example.com", userId: null },
    ]);
    const resContact = await POST(request(contactUnsub));
    expect(resContact.status).toBe(200);
    expect(mockSuppressionUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: "unsub@example.com" } }),
    );
    expect(mockNewsletterUpdateMany).toHaveBeenCalled();

    const domainDegraded = {
      type: "domain.updated",
      created_at: "2026-09-15T10:05:00Z",
      data: { name: "mail.familiarisenow.com", status: "failed" },
    };
    mockVerify.mockReturnValue(domainDegraded);
    const resDomain = await POST(request(domainDegraded));
    expect(resDomain.status).toBe(200);
    expect(mockRecordSystemErrorSafe).toHaveBeenCalled();
  });
});
