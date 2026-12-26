/**
 * @vitest-environment jsdom
 *
 * A raised hand, from both ends: lowering it reaches the host, and "Not now"
 * reaches the person who asked. Plus the line that offers to use less data.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

import { STAGE_QA_EVENT_TYPES } from "@/lib/meetings/stage-qa";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

type Listener = (event: unknown) => void;
const listeners = vi.hoisted(() => new Map<string, Listener>());
const call = vi.hoisted(() => ({
  id: "call-1",
  currentUserId: "me",
  microphone: { disable: vi.fn(async () => undefined) },
  requestPermissions: vi.fn(async () => undefined),
  setIncomingVideoEnabled: vi.fn(),
  setPreferredIncomingVideoResolution: vi.fn(),
  on: (name: string, listener: Listener) => {
    listeners.set(name, listener);
    return () => listeners.delete(name);
  },
}));
const incoming = vi.hoisted(() => ({ height: 720 }));
vi.mock("@stream-io/video-react-sdk", () => ({
  OwnCapability: { SEND_AUDIO: "send-audio", SEND_VIDEO: "send-video" },
  SfuModels: {
    ConnectionQuality: { POOR: 1 },
    TrackType: { VIDEO: 2 },
  },
  useCall: () => call,
  useCallStateHooks: () => ({
    useOwnCapabilities: () => [],
    useIsCallLive: () => true,
    useCallSettings: () => ({ backstage: { enabled: true } }),
    useLocalParticipant: () => ({ connectionQuality: 1 }),
    useParticipants: () => [],
    useCallSession: () => undefined,
    useIncomingVideoSettings: () => ({
      enabled: true,
      preferredResolution: { height: incoming.height, width: 0 },
    }),
  }),
}));

import { RoomLine } from "@/app/meetings/[id]/components/RoomLine";
import { StageRequestList } from "@/app/meetings/[id]/components/StageControls";
import { useStageControls } from "@/app/meetings/[id]/components/useStageControls";
import type { SessionInfo } from "@/app/meetings/[id]/session-info";

function Attendee() {
  const stage = useStageControls({ appointmentType: "WEBINAR", isHost: false });
  return (
    <button onClick={() => void stage.toggleHand()}>
      {stage.hasRaisedHand ? "Lower hand" : "Raise hand"}
    </button>
  );
}

function Host() {
  const stage = useStageControls({ appointmentType: "WEBINAR", isHost: true });
  return <StageRequestList stage={stage} />;
}

const stageChanged = (targetUserId: string, action: string) =>
  act(() => {
    listeners.get("custom")?.({
      custom: {
        type: STAGE_QA_EVENT_TYPES.STAGE_CHANGED,
        targetUserId,
        action,
      },
    });
  });

const press = async (name: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });

const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));

beforeEach(() => {
  vi.clearAllMocks();
  listeners.clear();
  incoming.height = 720;
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe("a raised hand", () => {
  it("is taken back on the server when lowered", async () => {
    render(<Attendee />);
    await press("Raise hand");
    await press("Lower hand");

    expect(fetchMock).toHaveBeenCalledWith("/api/meetings/call-1/stage", {
      method: "DELETE",
    });
    expect(screen.getByRole("button", { name: "Raise hand" })).toBeVisible();
  });

  it("leaves the host's list once its owner lowers it", () => {
    render(<Host />);
    act(() => {
      listeners.get("call.permission_request")?.({
        user: { id: "asha", name: "Asha" },
        permissions: ["send-audio"],
      });
    });
    expect(screen.getByText("Would like to speak (1)")).toBeInTheDocument();

    stageChanged("asha", "lower");

    expect(screen.queryByText(/Would like to speak/)).toBeNull();
  });

  it("is answered to the asker when the host says not now, and only to them", async () => {
    render(<Attendee />);
    await press("Raise hand");
    toast.mockClear();

    // Someone else's permissions changing leaves this hand up.
    act(() => {
      listeners.get("call.permissions_updated")?.({ user: { id: "other" } });
    });
    stageChanged("other", "revoke");
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Lower hand" })).toBeVisible();

    stageChanged("me", "revoke");

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Not now" }),
    );
    expect(screen.getByRole("button", { name: "Raise hand" })).toBeVisible();
  });
});

describe("a weak connection", () => {
  const info: SessionInfo = {
    appointmentId: null,
    hostName: null,
    counterpartName: null,
    offeringTitle: null,
    appointmentType: "CONSULTATION",
    isExtraSession: false,
    typeLabel: null,
    startsAt: null,
    endsAt: null,
    baseEndsAt: null,
    durationMinutes: null,
    extendedSeconds: 0,
    extensionsUsed: 0,
    organizationId: null,
    fallbackTitle: "Meeting",
    isHost: false,
  };
  function Line() {
    const stage = useStageControls({
      appointmentType: "CONSULTATION",
      isHost: false,
    });
    return (
      <RoomLine info={info} isHost={false} stage={stage} waitingCount={0} />
    );
  }

  it.each([
    [720, true],
    [480, false],
  ])(
    "offers to use less data: from %ip it keeps video on: %s",
    async (height, keepsVideo) => {
      incoming.height = height;
      render(<Line />);

      await press("Use less data");

      expect(call.setIncomingVideoEnabled).toHaveBeenCalledWith(keepsVideo);
    },
  );
});
