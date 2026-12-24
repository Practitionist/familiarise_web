/**
 * The message editor, driven with a message as the real SDK holds it in channel
 * state and saved through the real SDK's request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { format } from "date-fns";
import { StreamChat, type Event, type LocalMessage } from "stream-chat";

const context = vi.hoisted(() => ({
  message: undefined as unknown,
  updateMessage: undefined as unknown,
  finePointer: true,
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => context.finePointer,
}));
vi.mock("stream-chat-react", () => ({
  Attachment: () => null,
  useChatContext: () => ({
    client: { userID: "me", updateMessage: context.updateMessage },
    channel: { cid: "messaging:dm-me-them", data: {}, getConfig: () => ({}) },
  }),
  useMessageContext: () => ({
    message: context.message,
    handleRetry: vi.fn(),
  }),
  useMessageComposerController: () => ({ setQuotedMessage: vi.fn() }),
}));

import { CustomMessage } from "@/components/chat/CustomMessage";

const CID = "messaging:dm-me-them";
const SENT = "2026-12-23T03:38:00.000Z";
const me = { id: "me", name: "Me" };

/** What `channel.state.messages` holds for a message Stream sent us. */
function fromState(extra: object): LocalMessage {
  const client = new StreamChat("test-key");
  // As after `connectUser`, without a socket.
  client.userID = "me";
  client.user = me;
  client.wsPromise = Promise.resolve() as typeof client.wsPromise;
  const channel = client.channel("messaging", "dm-me-them");
  channel.initialized = true;
  client.dispatchEvent({
    type: "message.new",
    cid: CID,
    user: me,
    message: {
      id: "m1",
      text: "Hello",
      type: "regular",
      cid: CID,
      created_at: SENT,
      updated_at: SENT,
      user: me,
      ...extra,
    },
  } as unknown as Event);
  return channel.state.messages[0] as unknown as LocalMessage;
}

const sdk = new StreamChat("key", { allowServerSideConnect: true });
const post = vi.spyOn(sdk, "post");

beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  context.updateMessage = (edited: LocalMessage) => sdk.updateMessage(edited);
  context.message = fromState({});
  context.finePointer = true;
});
afterEach(() => vi.useRealTimers());

/** Radix closes its menu and moves focus on timers. */
const settle = () => act(() => new Promise((done) => setTimeout(done, 20)));

async function openEditor() {
  render(<CustomMessage />);
  if (!context.finePointer) {
    fireEvent.click(screen.getByTestId("message-bubble"));
  }
  const trigger = screen.getByRole("button", { name: "More message options" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Edit" }), {
    key: "Enter",
  });
  await settle();
  return screen.getByRole("textbox", {
    name: "Edit message",
  }) as HTMLTextAreaElement;
}

const sentMessage = () =>
  JSON.parse(JSON.stringify(post.mock.calls[0][1])).message;

describe("the message editor", () => {
  it.each([
    ["a mouse", true],
    ["touch", false],
  ])(
    "takes focus when Edit is chosen with %s, caret after the text",
    async (_pointer, finePointer) => {
      context.finePointer = finePointer;
      const editor = await openEditor();

      expect(document.activeElement).toBe(editor);
      expect(editor.selectionStart).toBe("Hello".length);
    },
  );

  it("keeps line breaks, and Enter saves", async () => {
    context.message = fromState({ text: "first line\nsecond line" });
    const editor = await openEditor();
    expect(editor.value).toBe("first line\nsecond line");

    fireEvent.change(editor, {
      target: { value: "first line\nsecond line ok" },
    });
    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });

    expect(sentMessage().text).toBe("first line\nsecond line ok");
  });

  it("leaves Shift+Enter and an input method's Enter to the textarea", async () => {
    const editor = await openEditor();

    // `fireEvent` answers false only when the default was prevented.
    expect(fireEvent.keyDown(editor, { key: "Enter", shiftKey: true })).toBe(
      true,
    );
    expect(fireEvent.keyDown(editor, { key: "Enter", isComposing: true })).toBe(
      true,
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("sends none of the client's own bookkeeping back as message data", async () => {
    const reaction = { type: "like", user_id: "them", created_at: SENT };
    context.message = fromState({
      member: { channel_role: "channel_member", notifications_muted: false },
      deleted_reply_count: 0,
      latest_reactions: [reaction],
      reaction_counts: { like: 1 },
      reaction_scores: { like: 1 },
      reaction_groups: { like: { count: 1, sum_scores: 1 } },
      booking_appointment_id: "apt-1",
    });
    expect(context.message).toMatchObject({ status: "received" });

    const editor = await openEditor();
    fireEvent.change(editor, { target: { value: "Changed" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });

    const payload = sentMessage();
    expect(payload).toMatchObject({
      id: "m1",
      text: "Changed",
      booking_appointment_id: "apt-1",
    });
    for (const local of [
      "status",
      "member",
      "reaction_groups",
      "deleted_reply_count",
    ]) {
      expect(payload).not.toHaveProperty(local);
    }
  });
});

it("says an edited message was sent at its send time, then that it was edited", () => {
  context.message = fromState({
    message_text_updated_at: "2026-12-23T03:40:00.000Z",
  });
  render(<CustomMessage />);

  expect(
    screen.getByText(`${format(new Date(SENT), "p")} · Edited`),
  ).toBeInTheDocument();
});
