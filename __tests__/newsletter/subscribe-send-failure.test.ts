/**
 * @jest-environment node
 */

/**
 * A signup writes the row first and sends the confirmation second. When the
 * send fails the row is already on the list, so the caller must be told —
 * silently reporting success strands the member at PENDING with no
 * confirmation link to click.
 *
 * A signing failure inside `buildConfirmUrl` must come back as a failed send,
 * never a throw out of `subscribe()` after the row was written.
 */

const mockUpsert = jest.fn();
const mockFindUnique = jest.fn();
const mockClaim = jest.fn().mockResolvedValue({ count: 1 });
const mockQueuedConfirmations = jest.fn().mockResolvedValue(0);
const mockSendConfirm = jest.fn();

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    newsletterMailingListMember: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      upsert: (...args: unknown[]) => mockUpsert(...args),
      updateMany: (...args: unknown[]) => mockClaim(...args),
    },
    emailOutbox: {
      count: (...args: unknown[]) => mockQueuedConfirmations(...args),
    },
  },
}));

jest.mock("../../lib/email", () => ({
  __esModule: true,
  sendNewsletterConfirmEmail: (...args: unknown[]) => mockSendConfirm(...args),
  sendNewsletterWelcomeEmail: jest.fn(),
}));

const mockCaptureMessage = jest.fn();
const mockCaptureException = jest.fn();

jest.mock("@sentry/core", () => jest.requireMock("@sentry/nextjs"));
jest.mock("@sentry/nextjs", () => ({
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

jest.mock("../../lib/auth/link-signing", () => ({
  canSignLinks: () => true,
  deriveAuthKey: () => Buffer.from("test-key"),
}));
jest.mock("../../lib/newsletter/tokens", () => ({
  verifyConfirmToken: jest.fn(),
  verifyUnsubscribeToken: jest.fn(),
}));

import { SIGNUP_COOLDOWN_MS, subscribe } from "../../lib/newsletter/service";

const input = { email: "Reader@Example.com ", source: "FOOTER" as never };

describe("subscribe — confirmation send failure", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindUnique.mockResolvedValue(null);
    mockUpsert.mockResolvedValue({});
  });

  it("reports CONFIRMATION_FAILED when the send fails, and still writes the row", async () => {
    mockSendConfirm.mockResolvedValue({ success: false, error: "no secret" });

    const result = await subscribe(input);

    expect(result).toEqual({ outcome: "CONFIRMATION_FAILED" });
    // The row must still be on the list — the address opted in.
    expect(mockUpsert).toHaveBeenCalledTimes(1);

    // Removing the reporting call must fail this test, not pass silently.
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining("newsletter confirmation email failed to send"),
      expect.objectContaining({
        level: "warning",
        tags: { subsystem: "newsletter" },
      }),
    );
    // Neither the address nor a signed link may reach the report.
    const reported = JSON.stringify(mockCaptureMessage.mock.calls);
    expect(reported).not.toContain("reader@example.com");
    expect(reported).not.toContain("token=");
  });

  it("does not throw when the sender reports failure", async () => {
    mockSendConfirm.mockResolvedValue({ success: false, error: "no secret" });
    await expect(subscribe(input)).resolves.toBeDefined();
  });

  it("reports CONFIRMATION_SENT on a successful send", async () => {
    mockSendConfirm.mockResolvedValue({ success: true, data: {} });

    await expect(subscribe(input)).resolves.toEqual({
      outcome: "CONFIRMATION_SENT",
    });
  });

  it("normalises the address before writing and sending", async () => {
    mockSendConfirm.mockResolvedValue({ success: true, data: {} });

    await subscribe(input);

    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: "reader@example.com" } }),
    );
    expect(mockSendConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ email: "reader@example.com" }),
    );
  });

  it("short-circuits an already-subscribed address without sending", async () => {
    mockFindUnique.mockResolvedValue({ status: "SUBSCRIBED" });

    await expect(subscribe(input)).resolves.toEqual({
      outcome: "ALREADY_SUBSCRIBED",
    });
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(mockSendConfirm).not.toHaveBeenCalled();
  });
});

describe("subscribe — linking the signed-in account", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindUnique.mockResolvedValue(null);
    mockUpsert.mockResolvedValue({});
    mockSendConfirm.mockResolvedValue({ success: true, data: {} });
  });

  const linked = () => mockUpsert.mock.calls[0][0].create.userId;

  it("links the session only when its verified email is the submitted one", async () => {
    await subscribe({
      ...input,
      sessionUser: {
        id: "u1",
        email: "READER@example.com",
        emailVerified: true,
      },
    });
    expect(linked()).toBe("u1");
  });

  it("never links a session to another address, or an unverified one", async () => {
    await subscribe({
      ...input,
      sessionUser: {
        id: "u1",
        email: "other@example.com",
        emailVerified: true,
      },
    });
    await subscribe({
      ...input,
      sessionUser: {
        id: "u1",
        email: "reader@example.com",
        emailVerified: false,
      },
    });
    expect(mockUpsert.mock.calls.map(([args]) => args.create.userId)).toEqual([
      null,
      null,
    ]);
  });
});

describe("subscribe — the signup cooldown", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindUnique.mockResolvedValue({ status: "PENDING" });
    mockUpsert.mockResolvedValue({});
    mockSendConfirm.mockResolvedValue({ success: true, data: {} });
  });

  it("sends one confirmation inside the cooldown and answers a repeat the same way", async () => {
    mockClaim
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const first = await subscribe(input);
    const second = await subscribe(input);

    expect(second).toEqual(first);
    expect(mockSendConfirm).toHaveBeenCalledTimes(1);
    const claim = mockClaim.mock.calls[0][0];
    expect(claim.where).toEqual({
      email: "reader@example.com",
      status: "PENDING",
      OR: [
        { confirmationSentAt: null },
        { confirmationSentAt: { lte: expect.any(Date) } },
      ],
    });
    const cutoff = claim.where.OR[1].confirmationSentAt.lte.getTime();
    expect(claim.data.confirmationSentAt.getTime() - cutoff).toBe(
      SIGNUP_COOLDOWN_MS,
    );
  });

  it("keeps the claim and reports a send when the confirmation waits for the relay", async () => {
    mockSendConfirm.mockResolvedValue({
      success: false,
      staged: true,
      error: new Error("timed out"),
    });
    mockQueuedConfirmations.mockResolvedValueOnce(1);

    await expect(subscribe(input)).resolves.toEqual({
      outcome: "CONFIRMATION_SENT",
    });

    expect(mockClaim).toHaveBeenCalledTimes(1);
    expect(mockQueuedConfirmations.mock.calls[0][0].where).toMatchObject({
      entityRef: "newsletter:reader@example.com",
      emailType: "NEWSLETTER_CONFIRM",
      status: { in: ["PENDING", "RETRY"] },
    });
  });

  it("frees the claim when the send fails, so the next signup sends", async () => {
    mockSendConfirm.mockResolvedValue({ success: false, error: "down" });

    await subscribe(input);

    const claimedAt = mockClaim.mock.calls[0][0].data.confirmationSentAt;
    expect(mockClaim).toHaveBeenLastCalledWith({
      where: { email: "reader@example.com", confirmationSentAt: claimedAt },
      data: { confirmationSentAt: null },
    });
  });

  it("leaves the claim to the compare-and-set alone, so a concurrent signup cannot reopen it", async () => {
    mockFindUnique.mockResolvedValue({ status: "UNSUBSCRIBED" });

    await subscribe(input);

    const { create, update } = mockUpsert.mock.calls[0][0];
    expect(update).not.toHaveProperty("confirmationSentAt");
    expect(create).not.toHaveProperty("confirmationSentAt");
  });
});
