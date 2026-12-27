/**
 * Stream keeps a soft-deleted message's text in channel state, so nothing that
 * previews a message may print it. The state here is what the real SDK builds
 * from its own `message.deleted` event.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { StreamChat, type Event } from "stream-chat";

const context = vi.hoisted(() => ({ message: undefined as unknown }));

vi.mock("stream-chat-react", () => ({
  Attachment: () => null,
  useChatContext: () => ({
    client: { userID: "me", on: () => ({ unsubscribe: () => {} }) },
    channel: { cid: "messaging:dm-me-them", getConfig: () => ({}) },
  }),
  useMessageContext: () => ({
    message: context.message,
    handleRetry: vi.fn(),
  }),
  useMessageComposerController: () => ({ setQuotedMessage: vi.fn() }),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("../../hooks/use-media-query", () => ({ useMediaQuery: () => true }));

import { ChannelItem } from "@/components/chat/ChannelItem";
import { CustomMessage } from "@/components/chat/CustomMessage";

beforeAll(() => {
  Object.assign(globalThis, {
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
});

const CID = "messaging:dm-me-them";
const AT = "2026-12-23T08:00:00.000Z";
const them = { id: "them", name: "Karen Anderson" };

const sent = (id: string, text: string, extra: object = {}) => ({
  id,
  text,
  type: "regular",
  cid: CID,
  created_at: AT,
  updated_at: AT,
  user: them,
  ...extra,
});

/** A soft delete as Stream delivers it: the text is still on the message. */
const deleted = (message: ReturnType<typeof sent>) => ({
  ...message,
  type: "deleted",
  deleted_at: "2026-12-23T08:01:00.000Z",
});

function liveChannel() {
  const client = new StreamChat("test-key");
  // As after `connectUser`, without a socket.
  client.userID = "me";
  client.user = { id: "me" };
  client.wsPromise = Promise.resolve();
  const channel = client.channel("messaging", "dm-me-them");
  channel.initialized = true;
  const emit = (type: string, message: object) =>
    client.dispatchEvent({ type, cid: CID, message, user: them } as Event);
  return { channel, emit };
}

describe("a deleted message's text", () => {
  it("leaves the conversation list as soon as the message is deleted", () => {
    const { channel, emit } = liveChannel();
    const message = sent("m1", "my home address is 4 Elm Road");
    emit("message.new", message);
    render(
      <ChannelItem
        channel={channel}
        isActive={false}
        isPinned={false}
        onClick={vi.fn()}
        onTogglePin={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByText(/my home address/)).toBeInTheDocument();

    act(() => emit("message.deleted", deleted(message)));

    expect(screen.getByText("This message was deleted")).toBeInTheDocument();
    expect(screen.queryByText(/my home address/)).not.toBeInTheDocument();
  });

  it("leaves the quote on a reply to it", () => {
    const { channel, emit } = liveChannel();
    const original = sent("m1", "my home address is 4 Elm Road");
    emit("message.new", original);
    emit(
      "message.new",
      sent("m2", "thanks, noted", {
        quoted_message_id: "m1",
        quoted_message: original,
      }),
    );
    emit("message.deleted", deleted(original));
    context.message = channel.state.messages.find((m) => m.id === "m2");

    render(<CustomMessage />);

    expect(screen.getByText("thanks, noted")).toBeInTheDocument();
    expect(screen.getByText("This message was deleted")).toBeInTheDocument();
    expect(screen.queryByText(/my home address/)).not.toBeInTheDocument();
  });
});
