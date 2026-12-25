/**
 * @vitest-environment node
 */

/**
 * #1270 — the two lies the moderation side-effects used to tell.
 *
 * The first is a ban that never reaches Stream. The database says banned, the
 * sessions are gone, the appointments are cancelled and refunded, and the
 * target's existing chat token keeps working for up to an hour — while the
 * summary handed back to the moderator said nothing about it.
 *
 * The second is CONTENT_REMOVED on a chat message. It was routed to the review
 * soft-delete, which returns `{}` when `reviewId` is null, and `reviewId` is
 * always null for a MESSAGE report: the report flipped to ACTION_TAKEN and the
 * message stayed in the channel.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const chat = vi.hoisted(() => ({
  revokeUserToken: vi.fn(async () => undefined),
  deactivateUser: vi.fn(async () => undefined),
  deleteMessage: vi.fn(async () => undefined),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    moderationAction: {
      update: vi.fn(async function () {
        return {};
      }),
    },
  },
}));

vi.mock("../../lib/stream-client", () => ({
  __esModule: true,
  getStreamChatClient: vi.fn(() => chat),
  withStreamCircuitBreaker: vi.fn(async (op: () => Promise<unknown>) => op()),
  // Mirrors the real predicate: a 404 means Stream answered, not that it is down.
  isExpectedStreamError: vi.fn(
    (e: unknown) => (e as { status?: number } | null)?.status === 404,
  ),
}));

vi.mock("../../lib/novu", () => ({
  notifyModerationWarning: vi.fn(async function () {
    return { success: true };
  }),
  notifyAccountSuspended: vi.fn(async function () {
    return { success: true };
  }),
  notifyAccountBanned: vi.fn(async function () {
    return { success: true };
  }),
  notifyVerificationStatusChanged: vi.fn(async function () {
    return { success: true };
  }),
}));
// #1653 — the email twins beside the bells; the prisma mock has no `user`.
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { REQUEST: 5_000 },
  sendAccountSuspendedEmail: vi.fn(async function () {
    return {
      sent: 1,
      skipped: 0,
      failed: 0,
    };
  }),
  sendAccountBannedEmail: vi.fn(async function () {
    return {
      sent: 1,
      skipped: 0,
      failed: 0,
    };
  }),
}));

vi.mock("../../lib/moderation/cancel-user-engagements", () => ({
  __esModule: true,
  cancelFutureEngagementsForUser: vi.fn(async function () {
    return {
      engagementsCancelled: 0,
      attendeeRemovals: 0,
      refundsIssued: 0,
      refundedPaise: 0,
      failures: [],
      refundedInFullOnUnreadableLedger: [],
      remaining: [],
    };
  }),
}));

import * as Sentry from "@sentry/nextjs";
import {
  applyBestEffortEffects,
  applyStreamEnforcement,
} from "../../lib/moderation/side-effects";

const banInput = {
  actionType: "USER_BANNED" as const,
  report: {
    id: "r1",
    type: "PROFILE" as const,
    targetUserId: "u1",
    reviewId: null,
  },
  staffUserId: "admin-1",
};

const removeMessageInput = {
  actionType: "CONTENT_REMOVED" as const,
  report: {
    id: "r2",
    type: "MESSAGE" as const,
    targetUserId: "u1",
    reviewId: null,
    streamMessageId: "msg-1",
  },
  staffUserId: "admin-1",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Stream enforcement reports its own failure", () => {
  it("marks the ban's Stream step failed and names it in errors", async () => {
    chat.revokeUserToken.mockRejectedValueOnce(new Error("Stream is down"));

    const summary = await applyBestEffortEffects(banInput, {});

    expect(summary.stream).toBe("failed");
    expect(summary.streamAttempts).toBe(1);
    expect(summary.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("stream: Stream is down"),
      ]),
    );
  });

  it("marks it ok when revoke and deactivate both land", async () => {
    const summary = await applyBestEffortEffects(banInput, {});

    expect(chat.revokeUserToken).toHaveBeenCalledWith("u1", expect.any(Date));
    expect(chat.deactivateUser).toHaveBeenCalledWith("u1", {
      mark_messages_deleted: false,
    });
    expect(summary.stream).toBe("ok");
    expect(summary.errors).toBeUndefined();
  });
});

describe("a ban of someone Stream does not hold", () => {
  const refusal = (what: string) =>
    Object.assign(
      new Error(
        `StreamChat error code 16: UpdateUsersPartial failed with error: "user u1 ${what}"`,
      ),
      { code: 16, status: 404 },
    );
  const HOUR = 3_600_000;

  it("is settled at once when the account was deleted, which cannot connect", async () => {
    chat.revokeUserToken.mockRejectedValueOnce(refusal("was deleted"));

    const summary = await applyBestEffortEffects(banInput, {});

    expect(summary.stream).toBe("ok");
    expect(chat.deactivateUser).not.toHaveBeenCalled();
  });

  it("stays owed, unreported, while a token issued before the ban could still create the account", async () => {
    chat.revokeUserToken.mockRejectedValueOnce(refusal("does not exist"));

    const summary = await applyBestEffortEffects(banInput, {});

    expect(summary.stream).toBe("failed");
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("is settled by the sweep once every such token has expired", async () => {
    const ban = (agoMs: number) => {
      chat.revokeUserToken.mockRejectedValueOnce(refusal("does not exist"));
      return applyStreamEnforcement(
        "USER_BANNED",
        banInput.report,
        new Date(Date.now() - agoMs),
      );
    };
    await expect(ban(HOUR / 2)).rejects.toThrow("does not exist");
    // The action row is dated before its ban commits, so just past the hour is too soon.
    await expect(ban(HOUR + 60_000)).rejects.toThrow("does not exist");
    await expect(ban(HOUR + 6 * 60_000)).resolves.toBeUndefined();
  });

  it("still fails and reports when Stream itself is down", async () => {
    chat.revokeUserToken.mockRejectedValueOnce(new Error("socket hang up"));

    const summary = await applyBestEffortEffects(banInput, {});

    expect(summary.stream).toBe("failed");
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});

describe("CONTENT_REMOVED on a chat message", () => {
  it("deletes the reported message on Stream", async () => {
    const summary = await applyBestEffortEffects(removeMessageInput, {});

    expect(chat.deleteMessage).toHaveBeenCalledWith("msg-1");
    expect(summary.stream).toBe("ok");
  });

  it("reports the failure when the delete does not land", async () => {
    chat.deleteMessage.mockRejectedValueOnce(new Error("timeout"));

    const summary = await applyBestEffortEffects(removeMessageInput, {});

    expect(summary.stream).toBe("failed");
    expect(summary.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("message-delete: timeout"),
      ]),
    );
  });

  it("treats an already-gone message as success, not as a failure", async () => {
    chat.deleteMessage.mockRejectedValueOnce(
      Object.assign(new Error("message does not exist"), { status: 404 }),
    );

    const summary = await applyBestEffortEffects(removeMessageInput, {});

    expect(summary.stream).toBe("ok");
  });

  it("does not call Stream for a review report, which has no message", async () => {
    const summary = await applyBestEffortEffects(
      {
        actionType: "CONTENT_REMOVED" as const,
        report: {
          id: "r3",
          type: "REVIEW" as const,
          targetUserId: "u1",
          reviewId: "review-1",
        },
        staffUserId: "admin-1",
      },
      { reviewRemoved: true },
    );

    expect(chat.deleteMessage).not.toHaveBeenCalled();
    expect(summary.stream).toBeUndefined();
  });
});
