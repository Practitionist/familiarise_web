/**
 * Own messages can be edited and deleted only inside the channel type's windows;
 * a delete-any-message holder is exempt from the delete window, as Stream is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StreamChat, type LocalMessage } from "stream-chat";

import { SUPPORT_STREAM_USER_ID } from "@/lib/stream/support-user";

let currentMessage: Record<string, unknown>;
let currentChannel: Record<string, unknown>;
const toast = vi.hoisted(() => vi.fn());
const updateMessage = vi.hoisted(() => vi.fn());
const deleteMessage = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/consultee/abc/messages",
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast }),
}));
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
vi.mock("stream-chat-react", () => ({
  Attachment: () => null,
  useChatContext: () => ({
    client: { userID: "me", updateMessage, deleteMessage },
    channel: currentChannel,
  }),
  useMessageContext: () => ({ message: currentMessage }),
  useMessageComposerController: () => ({ setQuotedMessage: vi.fn() }),
}));

import { CustomMessage } from "@/components/chat/CustomMessage";

const SENT = new Date("2026-12-22T10:00:00Z");
const WINDOWS = { message_edit_window: 900, message_delete_window: 900 };
const HINT = "Messages can be changed for 15 minutes after sending";

function channel(
  config: Record<string, number> = WINDOWS,
  capabilities: string[] = [],
  cid = "messaging:dm-me-them",
) {
  currentChannel = {
    cid,
    data: { own_capabilities: capabilities },
    getConfig: () => config,
  };
}

function message(overrides: Record<string, unknown> = {}) {
  currentMessage = {
    id: "m1",
    type: "regular",
    text: "Hello",
    created_at: SENT,
    user: { id: "me", name: "Me" },
    status: "received",
    ...overrides,
  };
}

const minutesAfterSend = (minutes: number) =>
  vi.setSystemTime(SENT.getTime() + minutes * 60_000);

const openMenu = () =>
  fireEvent.keyDown(
    screen.getByRole("button", { name: "More message options" }),
    { key: "Enter" },
  );
const item = (name: string) => screen.queryByRole("menuitem", { name });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  minutesAfterSend(1);
  channel();
  message();
});
afterEach(() => vi.useRealTimers());

describe.each([
  ["a personal DM", "messaging:dm-me-them"],
  ["an organisation-scoped DM", "messaging:dmo-org-pair"],
  ["an organisation event chat", "team:class-c1"],
])("a learner's own message in %s", (_where, cid) => {
  beforeEach(() => channel(WINDOWS, [], cid));

  it("offers Edit and Delete at 14 minutes", () => {
    minutesAfterSend(14);
    render(<CustomMessage />);
    openMenu();
    expect(item("Edit")).toBeInTheDocument();
    expect(item("Delete")).toBeInTheDocument();
    expect(item(HINT)).not.toBeInTheDocument();
  });

  it("explains the window instead at 16 minutes", () => {
    minutesAfterSend(16);
    render(<CustomMessage />);
    openMenu();
    expect(item("Edit")).not.toBeInTheDocument();
    expect(item("Delete")).not.toBeInTheDocument();
    expect(item(HINT)).toHaveAttribute("aria-disabled", "true");
  });
});

it("withdraws both actions from a menu left open past the window", () => {
  minutesAfterSend(14);
  render(<CustomMessage />);
  openMenu();
  expect(item("Edit")).toBeInTheDocument();

  act(() => vi.advanceTimersByTime(61_000));

  expect(item("Edit")).not.toBeInTheDocument();
  expect(item("Delete")).not.toBeInTheDocument();
  expect(item(HINT)).toBeInTheDocument();
});

it("has no limit while the channel type sets none", () => {
  channel({ message_edit_window: 0, message_delete_window: 0 });
  minutesAfterSend(60 * 24);
  render(<CustomMessage />);
  openMenu();
  expect(item("Edit")).toBeInTheDocument();
  expect(item("Delete")).toBeInTheDocument();
});

it("keeps Delete, not Edit, for a host who may delete any message", () => {
  channel(WINDOWS, ["delete-any-message"], "team:webinar-w1");
  minutesAfterSend(16);
  render(<CustomMessage />);
  openMenu();
  expect(item("Edit")).not.toBeInTheDocument();
  expect(item("Delete")).toBeInTheDocument();
});

it("never offers a host Edit or Delete on a learner's message", () => {
  channel(WINDOWS, ["delete-any-message"], "team:webinar-w1");
  message({ user: { id: "learner", name: "Learner" } });
  render(<CustomMessage />);
  openMenu();
  expect(item("Edit")).not.toBeInTheDocument();
  expect(item("Delete")).not.toBeInTheDocument();
  expect(item("Report Message")).toBeInTheDocument();
});

it("gives a support message no menu", () => {
  message({ user: { id: SUPPORT_STREAM_USER_ID, name: "Support" } });
  render(<CustomMessage />);
  expect(
    screen.queryByRole("button", { name: "More message options" }),
  ).not.toBeInTheDocument();
});

describe("a refusal because the window has passed", () => {
  const refusal = Object.assign(new Error("too late"), { code: 142 });

  it("leaves edit mode, restores the text and says why, without retrying", async () => {
    updateMessage.mockRejectedValue(refusal);
    render(<CustomMessage />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const input = screen.getByRole("textbox", { name: "Edit message" });
    fireEvent.change(input, { target: { value: "Changed" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("Hello")).toBeInTheDocument();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Too late to edit",
        description: `${HINT}.`,
      }),
    );
    expect(updateMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the known window", WINDOWS, `${HINT}.`],
    [
      "a client that has not read the new window yet",
      {},
      "It is too long since this message was sent.",
    ],
  ])("says a delete is too late, with %s", async (_when, config, why) => {
    channel(config);
    deleteMessage.mockRejectedValue(refusal);
    render(<CustomMessage />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Yes, Delete" }));
    });

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Too late to delete",
        description: why,
      }),
    );
  });
});

it("tells the sender what deleting does", () => {
  render(<CustomMessage />);
  openMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent(
    "Others in this chat will see “This message was deleted”. Our support team can still read it",
  );
});

it.each([
  ["the sender", "me"],
  ["the receiver", "them"],
])("marks an edited message for %s", (_who, author) => {
  message({
    user: { id: author, name: author },
    message_text_updated_at: "2026-12-22T10:02:00Z",
  });
  render(<CustomMessage />);
  expect(screen.getByText(/ · Edited$/)).toBeInTheDocument();
});

it("shows no mark on an unedited message", () => {
  render(<CustomMessage />);
  expect(screen.queryByText(/Edited/)).not.toBeInTheDocument();
});

/** The body the real SDK posts when the open editor saves `text`. */
async function savedPayload(text: string) {
  const sdk = new StreamChat("key", { allowServerSideConnect: true });
  const post = vi.spyOn(sdk, "post").mockResolvedValue({});
  updateMessage.mockImplementationOnce((edited: LocalMessage) =>
    sdk.updateMessage(edited),
  );
  render(<CustomMessage />);
  openMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit message" }), {
    target: { value: text },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  return JSON.parse(JSON.stringify(post.mock.calls[0][1])).message;
}

describe("saving an edit", () => {
  const image = { type: "image", image_url: "https://cdn.example/a.png" };
  const preview = {
    type: "image",
    og_scrape_url: "https://example.com/post",
    title_link: "https://example.com/post",
  };

  it("keeps everything on the message but the text", async () => {
    message({
      cid: "messaging:dm-me-them",
      updated_at: SENT,
      deleted_at: null,
      pinned_at: SENT,
      attachments: [image],
      booking_appointment_id: "apt-1",
      mentioned_users: [{ id: "them", name: "Them" }],
      quoted_message_id: "m0",
      quoted_message: { id: "m0", text: "Earlier", created_at: SENT },
      reaction_counts: { like: 1 },
    });

    const payload = await savedPayload("Changed");

    expect(payload).toMatchObject({
      id: "m1",
      text: "Changed",
      attachments: [image],
      booking_appointment_id: "apt-1",
      mentioned_users: ["them"],
      quoted_message_id: "m0",
      pinned: true,
    });
    for (const readOnly of [
      "user",
      "type",
      "created_at",
      "quoted_message",
      "reaction_counts",
    ]) {
      expect(payload).not.toHaveProperty(readOnly);
    }
  });

  it.each([
    ["keeps", "See https://example.com/post now", [image, preview]],
    ["keeps", "See https://example.com/post.", [image, preview]],
    ["drops", "Never mind", [image]],
    ["drops", "See https://example.com/postscript", [image]],
  ])(
    "%s a link preview according to whether the text still has its link",
    async (_verb, text, expected) => {
      message({ attachments: [image, preview] });
      expect((await savedPayload(text)).attachments).toEqual(expected);
    },
  );
});
