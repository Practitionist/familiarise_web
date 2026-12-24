/**
 * A Messages link the viewer can no longer open says so in the conversation
 * pane, instead of "No conversation selected".
 */
import { expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";

vi.mock("../../providers/MaintenanceProvider", () => ({
  useMaintenanceState: () => ({ phase: "NORMAL" }),
}));

vi.mock("stream-chat-react", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    react.createElement("div", null, children);

  return {
    Channel: passthrough,
    Window: passthrough,
    MessageList: () =>
      react.createElement("div", { "data-testid": "message-list" }),
    VirtualizedMessageList: () =>
      react.createElement("div", { "data-testid": "message-list" }),
    MessageComposer: () =>
      react.createElement("div", { "data-testid": "message-composer" }),
    WithComponents: passthrough,
    useChatContext: () => ({ channel: undefined }),
    useChannelStateContext: () => ({ messages: [], channel: undefined }),
  };
});

vi.mock("../../components/chat/AppointmentDocumentsHint", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return {
    AppointmentDocumentsHint: () =>
      react.createElement("div", {
        "data-testid": "appointment-documents-hint",
      }),
  };
});

vi.mock("../../components/chat/BookingTag", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return {
    BookingTagComposer: () =>
      react.createElement("div", { "data-testid": "message-composer" }),
  };
});

vi.mock("../../components/chat/ComposerDraftPersistence", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return {
    ComposerDraftPersistence: () =>
      react.createElement("div", { "data-testid": "composer-draft" }),
  };
});

vi.mock("../../components/chat/CustomChannelHeader", () => ({
  CustomChannelHeader: () => null,
}));
vi.mock("../../components/chat/CustomMessage", () => ({
  CustomMessage: () => null,
}));
vi.mock("../../components/chat/SupportInterventionBanner", () => ({
  SupportInterventionBanner: () => null,
}));
vi.mock("../../components/chat/SystemMessage", () => ({
  SystemMessage: () => null,
}));
vi.mock("../../components/stream/StreamErrorBoundary", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return {
    StreamChatErrorBoundary: ({ children }: { children?: React.ReactNode }) =>
      react.createElement("div", null, children),
  };
});
vi.mock("../../lib/stream-channel-ids", () => ({
  isEventChannel: () => false,
  parseEventChannelId: (id: string) =>
    id.startsWith("class-")
      ? { eventType: "class", eventId: id.slice("class-".length) }
      : null,
}));

import { ChatContainer } from "@/components/chat/ChatContainer";
import { ChatPaneProvider } from "@/components/chat/ChatPaneContext";

const pane = (unavailableLink: "event" | "conversation" | null) => ({
  conversationOpen: true,
  openConversation: () => {},
  unavailableLink,
});

it("names an event chat the viewer can no longer open", () => {
  render(
    <ChatPaneProvider value={pane("event")}>
      <ChatContainer />
    </ChatPaneProvider>,
  );
  expect(
    screen.getByText("This event chat is no longer available to you"),
  ).toBeInTheDocument();
});

it("keeps the picker prompt when no link failed", () => {
  render(
    <ChatPaneProvider value={pane(null)}>
      <ChatContainer />
    </ChatPaneProvider>,
  );
  expect(screen.getByText("No conversation selected")).toBeInTheDocument();
});
