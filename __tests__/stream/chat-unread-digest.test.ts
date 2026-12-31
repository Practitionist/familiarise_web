/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const claims = vi.hoisted(() => new Set<string>());
const mockStageBell = vi.hoisted(() => vi.fn());
const mockStagePrepared = vi.hoisted(() => vi.fn());
const mockFlush = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockFindMany = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => {
  const tx = {
    idempotencyRecord: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: { scope: string; key: string; userId: string };
        }) => {
          const k = `${data.scope}|${data.key}|${data.userId}`;
          if (claims.has(k))
            throw Object.assign(new Error("dup"), { code: "P2002" });
          claims.add(k);
        },
      ),
    },
  };
  return {
    __esModule: true,
    default: {
      user: {
        findUnique: (...a: unknown[]) => mockFindUnique(...a),
        findMany: (...a: unknown[]) => mockFindMany(...a),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      appointmentOccurrence: {
        findFirst: vi.fn(async function () {
          return {
            startsAt: new Date("2026-11-12T11:30:00Z"),
            appointment: { organizationId: null },
          };
        }),
      },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});
vi.mock("../../lib/novu/stage-bell", () => ({
  stageBell: (...a: unknown[]) => mockStageBell(...a),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...a: unknown[]) => mockFlush(...a),
}));
// Static markup stands in for @react-email/render; it is the same tree.
vi.mock("../../lib/email/render", () => ({
  renderEmail: async (el: import("react").ReactElement) => {
    const html = (
      await vi.importActual<typeof import("react-dom/server")>(
        "react-dom/server",
      )
    ).renderToStaticMarkup(el);
    return { html, text: html.replace(/<[^>]+>/g, " ") };
  },
}));
vi.mock("../../lib/email/send-to-recipients", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/email/send-to-recipients")
  >("../../lib/email/send-to-recipients")),
  stagePreparedEmails: (...a: unknown[]) => mockStagePrepared(...a),
}));

import { handleUnreadMessageReminder } from "../../lib/stream/chat/unread-digest";
import { SUPPORT_STREAM_USER_ID } from "../../lib/stream/support-user";
import { streamUnreadMessageReminderSchema } from "../../schemas/webhooks/stream";
import type { PreparedRecipientEmails } from "../../lib/email/send-to-recipients";

const SECRET = "my private question about dosage";

function rawEvent(recipient = "0190a000-0000-7000-8000-000000000002") {
  return {
    type: "user.unread_message_reminder",
    created_at: "2026-11-10T09:10:00.000Z",
    user: { id: recipient, name: "Client", role: "user" },
    channels: {
      "messaging:dm-u_client-u_expert": {
        channel: {
          id: "dm-u_client-u_expert",
          type: "messaging",
          cid: "messaging:dm-u_client-u_expert",
          members: [
            {
              user_id: "0190a000-0000-7000-8000-000000000002",
              user: {
                id: "0190a000-0000-7000-8000-000000000002",
                name: "Client",
              },
            },
            {
              user_id: "0190a000-0000-7000-8000-000000000001",
              user: {
                id: "0190a000-0000-7000-8000-000000000001",
                name: "Asha",
              },
            },
            { user_id: SUPPORT_STREAM_USER_ID },
          ],
        },
        messages: [
          {
            id: "m2",
            text: SECRET,
            type: "regular",
            user: { id: "0190a000-0000-7000-8000-000000000001" },
          },
          {
            id: "m1",
            text: SECRET,
            type: "regular",
            user: { id: "0190a000-0000-7000-8000-000000000001" },
          },
        ],
      },
    },
  };
}

const parse = (recipient?: string) =>
  streamUnreadMessageReminderSchema.parse(rawEvent(recipient));

function liveUser(over: Record<string, unknown> = {}) {
  return { banned: false, erasedAt: null, timezone: "Asia/Kolkata", ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
  claims.clear();
  mockFindUnique.mockResolvedValue(liveUser());
  mockStageBell.mockResolvedValue({ id: "bell" });
  mockStagePrepared.mockResolvedValue([]);
  mockFindMany.mockImplementation(
    async ({ select }: { select: Record<string, unknown> }) =>
      select.email
        ? [
            {
              id: "0190a000-0000-7000-8000-000000000002",
              email: "c@example.com",
              name: "Client",
              timezone: "Asia/Kolkata",
              notificationPreferences: null,
            },
          ]
        : [{ id: "0190a000-0000-7000-8000-000000000001", name: "Asha" }],
  );
});

function preparedEmail(): PreparedRecipientEmails {
  return mockStagePrepared.mock.calls[0][1];
}

describe("chat unread digest", () => {
  it("stages one digest per user per window when the same event arrives twice", async () => {
    await handleUnreadMessageReminder(parse());
    await handleUnreadMessageReminder(parse());

    expect(mockStageBell).toHaveBeenCalledTimes(1);
    expect(mockStagePrepared).toHaveBeenCalledTimes(1);
    expect(mockStageBell.mock.calls[0][1]).toMatchObject({
      recipients: ["0190a000-0000-7000-8000-000000000002"],
      dedupeKey:
        "chat-digest:0190a000-0000-7000-8000-000000000002:2026-11-10T09:00:00.000Z",
    });
  });

  it("never puts message text in the email, the bell or the stored payload", async () => {
    const parsed = parse();
    expect(JSON.stringify(parsed)).not.toContain(SECRET);

    await handleUnreadMessageReminder(parsed);

    const [message] = preparedEmail().messages;
    expect(message.html).toContain("2 new messages from Asha");
    expect(message.html).toContain("12 Nov 2026");
    expect(`${message.html}${message.text}`).not.toContain(SECRET);
    expect(JSON.stringify(mockStageBell.mock.calls[0][1])).not.toContain(
      SECRET,
    );
  });

  it("skips the support user and ids with no user row", async () => {
    await handleUnreadMessageReminder(parse(SUPPORT_STREAM_USER_ID));
    await handleUnreadMessageReminder(parse("system-bot"));
    expect(mockFindUnique).not.toHaveBeenCalled();
    mockFindUnique.mockResolvedValueOnce(null);
    await handleUnreadMessageReminder(
      parse("0190a000-0000-7000-8000-00000000000f"),
    );

    expect(mockStageBell).not.toHaveBeenCalled();
    expect(mockStagePrepared).not.toHaveBeenCalled();
  });

  it.each([
    ["banned", { banned: true }],
    ["erased", { erasedAt: new Date() }],
  ])("skips a %s recipient", async (_label, over) => {
    mockFindUnique.mockResolvedValueOnce(liveUser(over));
    await handleUnreadMessageReminder(parse());
    expect(mockStageBell).not.toHaveBeenCalled();
  });

  it("stages no email for a user who opted out", async () => {
    mockFindMany.mockImplementation(
      async ({ select }: { select: Record<string, unknown> }) =>
        select.email
          ? [
              {
                id: "0190a000-0000-7000-8000-000000000002",
                email: "c@example.com",
                name: "Client",
                timezone: null,
                notificationPreferences: {
                  allNotifications: true,
                  emailEnabled: false,
                },
              },
            ]
          : [{ id: "0190a000-0000-7000-8000-000000000001", name: "Asha" }],
    );
    await handleUnreadMessageReminder(parse());
    expect(preparedEmail().messages).toHaveLength(0);
  });

  it.each([
    ["no user id", { user: {} }],
    ["channels as a list", { channels: [] }],
    [
      "a channel without members",
      {
        channels: {
          x: { channel: { id: "a", type: "messaging", cid: "messaging:a" } },
        },
      },
    ],
  ])("rejects a malformed event: %s", (_label, patch) => {
    expect(
      streamUnreadMessageReminderSchema.safeParse({ ...rawEvent(), ...patch })
        .success,
    ).toBe(false);
  });
});
