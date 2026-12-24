/**
 * @vitest-environment node
 */

/**
 * Stream answers 201 to a send into a read-only channel and stores nothing, so
 * the room mirror reads the chat's row and posts only into a chat that is open.
 */

import { beforeEach, expect, it, vi } from "vitest";
const sendMessage = vi.hoisted(() =>
  vi.fn(async function () {
    return { message: { id: "stream-msg-1" } };
  }),
);
const findUnique = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    chatChannel: { findUnique: (...a: unknown[]) => findUnique(...a) },
    appointmentParticipant: {
      findFirst: async () => ({ userId: "learner-1" }),
    },
  },
}));
vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => true,
  getStreamChatClient: () => ({ channel: () => ({ sendMessage }) }),
}));

import { mirrorChatMessageToStreamChannel } from "@/lib/meetings/mirror-room-chat";
import { getDmChannelId } from "@/lib/stream-utils";

const mirror = () =>
  mirrorChatMessageToStreamChannel({
    appointment: { id: "appt-1", webinar: { id: "web-1" } },
    senderUserId: "user-1",
    text: "hello",
    callId: "call-1",
    roomMessageId: "room-msg-1",
  });

beforeEach(() => vi.clearAllMocks());

it("posts nothing into a read-only chat and records no message id", async () => {
  findUnique.mockResolvedValue({ frozenAt: new Date(), purgedAt: null });

  await expect(mirror()).resolves.toBeNull();
  expect(sendMessage).not.toHaveBeenCalled();
});

it("posts nothing when the chat has no row yet", async () => {
  findUnique.mockResolvedValue(null);

  await expect(mirror()).resolves.toBeNull();
  expect(sendMessage).not.toHaveBeenCalled();
});

it("posts into an open chat and returns Stream's message id", async () => {
  findUnique.mockResolvedValue({ frozenAt: null, purgedAt: null });

  await expect(mirror()).resolves.toBe("stream-msg-1");
  expect(findUnique).toHaveBeenCalledWith(
    expect.objectContaining({ where: { streamChannelId: "webinar-web-1" } }),
  );
});

it("posts an organisation-funded booking on a personal plan into the organisation's thread", async () => {
  findUnique.mockResolvedValue({ frozenAt: null, purgedAt: null });

  await mirrorChatMessageToStreamChannel({
    appointment: {
      id: "appt-2",
      appointmentType: "CONSULTATION",
      organizationId: "org-a",
      consultation: {
        consultationPlan: {
          organizationId: null,
          expertProfile: { userId: "expert-1" },
        },
      },
    },
    senderUserId: "learner-1",
    text: "hello",
    callId: "call-2",
    roomMessageId: "room-msg-2",
  });

  expect(findUnique).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        streamChannelId: getDmChannelId("expert-1", "learner-1", "org-a"),
      },
    }),
  );
});
