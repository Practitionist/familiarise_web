/**
 * @vitest-environment node
 *
 * The Messages dot comes from Stream's reminder, whatever the digest decides,
 * for personal direct chats only, and a late reminder never re-lights what the
 * person has already seen.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "0190a000-0000-7000-8000-000000000002";
const OTHER = "0190a000-0000-7000-8000-000000000001";

const row = vi.hoisted(() => ({
  banned: false,
  erasedAt: null as Date | null,
  timezone: "Asia/Kolkata",
  chatUnreadAt: null as Date | null,
  chatSeenAt: null as Date | null,
}));
const written = vi.hoisted(() => [] as string[]);
const digest = vi.hoisted(() => ({
  claim: vi.fn(),
  prepare: vi.fn(),
}));
const viewer = vi.hoisted(() => ({ id: "" as string | null }));

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: async () => ({ ...row }),
      findMany: async () => [{ id: OTHER, name: "Asha" }],
      update: async (args: {
        where: { id: string };
        data: { chatSeenAt: Date };
      }) => {
        written.push(args.where.id);
        Object.assign(row, args.data);
      },
      updateMany: async (args: {
        where: { OR: [unknown, { chatUnreadAt: { lt: Date } }] };
        data: { chatUnreadAt: Date };
      }) => {
        const before = args.where.OR[1].chatUnreadAt.lt;
        if (row.chatUnreadAt && row.chatUnreadAt >= before) return;
        Object.assign(row, args.data);
      },
    },
    appointmentOccurrence: { findFirst: async () => null },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ idempotencyRecord: { create: digest.claim } }),
  },
}));
vi.mock("@/lib/email/senders/chat", () => ({
  CHAT_UNREAD_DIGEST_EMAIL_TYPE: "CHAT_UNREAD_DIGEST",
  chatDigestLine: () => "line",
  prepareChatUnreadDigestEmail: digest.prepare,
}));
vi.mock("@/lib/email/send-to-recipients", () => ({
  stagePreparedEmails: async () => [],
}));
vi.mock("@/lib/novu/stage-bell", () => ({ stageBell: async () => ({}) }));
vi.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: async () => undefined,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () =>
    viewer.id
      ? { session: { user: { id: viewer.id } } }
      : { error: new Response(null, { status: 401 }) },
}));

import { GET, POST } from "@/app/api/stream/unread/route";
import { handleUnreadMessageReminder } from "@/lib/stream/chat/unread-digest";
import { streamUnreadMessageReminderSchema } from "@/schemas/webhooks/stream";

const reminder = (
  channelId: string,
  sentAt: string,
  createdAt = "2026-12-31T10:32:00.000Z",
) =>
  streamUnreadMessageReminderSchema.parse({
    type: "user.unread_message_reminder",
    created_at: createdAt,
    user: { id: ME },
    channels: {
      [`messaging:${channelId}`]: {
        channel: {
          id: channelId,
          type: "messaging",
          cid: `messaging:${channelId}`,
          members: [{ user_id: ME }, { user_id: OTHER }],
        },
        messages: [
          { type: "regular", created_at: sentAt, user: { id: OTHER } },
        ],
      },
    },
  });

const unread = async () =>
  ((await (await GET()).json()) as { unread: boolean }).unread;

async function openMessagesAt(iso: string) {
  vi.setSystemTime(new Date(iso));
  await POST();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  digest.claim.mockResolvedValue({});
  digest.prepare.mockResolvedValue({ messages: [] });
  Object.assign(row, {
    banned: false,
    erasedAt: null,
    chatUnreadAt: null,
    chatSeenAt: null,
  });
  written.length = 0;
  viewer.id = ME;
});

describe("the unread dot", () => {
  it("lights for an unread personal direct chat and goes out on opening Messages", async () => {
    expect(await unread()).toBe(false);
    await handleUnreadMessageReminder(
      reminder("dmh-abc", "2026-12-31T10:02:00.000Z"),
    );
    expect(await unread()).toBe(true);

    await openMessagesAt("2026-12-31T10:40:00.000Z");
    expect(await unread()).toBe(false);
    expect(written).toEqual([ME]);
  });

  it("is not re-lit by a late reminder for a message sent before Messages was opened", async () => {
    await openMessagesAt("2026-12-31T10:20:00.000Z");
    // Raised and delivered after the visit, about a message from before it.
    await handleUnreadMessageReminder(
      reminder("dmh-abc", "2026-12-31T10:02:00.000Z"),
    );
    expect(await unread()).toBe(false);

    await handleUnreadMessageReminder(
      reminder("dmh-abc", "2026-12-31T10:25:00.000Z"),
    );
    expect(await unread()).toBe(true);
  });

  it("never moves back when an older reminder is replayed", async () => {
    await handleUnreadMessageReminder(
      reminder("dmh-abc", "2026-12-31T10:25:00.000Z"),
    );
    await handleUnreadMessageReminder(
      reminder("dmh-xyz", "2026-12-31T10:02:00.000Z"),
    );
    expect(row.chatUnreadAt).toEqual(new Date("2026-12-31T10:25:00.000Z"));
  });

  it.each([
    ["an organisation's direct chat", "dmo-org-pair"],
    ["a plan's team chat", "collab-webinar-p1"],
  ])("ignores %s", async (_label, channelId) => {
    await handleUnreadMessageReminder(
      reminder(channelId, "2026-12-31T10:02:00.000Z"),
    );
    expect(await unread()).toBe(false);
    // The digest still covers it.
    expect(digest.claim).toHaveBeenCalledTimes(1);
  });

  it("lights whatever becomes of the digest", async () => {
    // Already sent in this window.
    digest.claim.mockRejectedValue(
      Object.assign(new Error("dup"), { code: "P2002" }),
    );
    await handleUnreadMessageReminder(
      reminder("dmh-abc", "2026-12-31T10:02:00.000Z"),
    );
    expect(await unread()).toBe(true);

    // The email side fails outright.
    row.chatUnreadAt = null;
    digest.prepare.mockRejectedValue(new Error("render failed"));
    await expect(
      handleUnreadMessageReminder(
        reminder("dmh-abc", "2026-12-31T10:02:00.000Z"),
      ),
    ).rejects.toThrow("render failed");
    expect(await unread()).toBe(true);
  });

  it("stays dark for a banned or erased person, and refuses a signed-out caller", async () => {
    row.banned = true;
    await handleUnreadMessageReminder(
      reminder("dmh-abc", "2026-12-31T10:02:00.000Z"),
    );
    row.banned = false;
    row.erasedAt = new Date();
    await handleUnreadMessageReminder(
      reminder("dmh-abc", "2026-12-31T10:02:00.000Z"),
    );
    expect(row.chatUnreadAt).toBeNull();

    viewer.id = null;
    expect((await POST()).status).toBe(401);
    expect(written).toEqual([]);
  });
});
