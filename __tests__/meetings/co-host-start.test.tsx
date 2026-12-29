/**
 * @vitest-environment jsdom
 *
 * The Start button of a co-host: before the booked start the line says who can
 * start and from when they can; at the start the button appears by itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
const call = vi.hoisted(() => ({
  id: "call-1",
  currentUserId: "me",
  microphone: { disable: vi.fn() },
  on: () => () => undefined,
}));
vi.mock("@stream-io/video-react-sdk", () => ({
  OwnCapability: { SEND_AUDIO: "send-audio", SEND_VIDEO: "send-video" },
  SfuModels: { ConnectionQuality: { POOR: 1 }, TrackType: { VIDEO: 2 } },
  useCall: () => call,
  useCallStateHooks: () => ({
    useOwnCapabilities: () => ["send-audio", "send-video"],
    useIsCallLive: () => false,
    useCallSettings: () => ({ backstage: { enabled: true } }),
    useCallSession: () => undefined,
  }),
}));

import { RoomLine } from "@/app/meetings/[id]/components/RoomLine";
import { useStageControls } from "@/app/meetings/[id]/components/useStageControls";
import type { SessionInfo } from "@/app/meetings/[id]/session-info";

const STARTS_AT = new Date("2027-01-14T11:15:00Z");
const info: SessionInfo = {
  appointmentId: null,
  hostName: "Hannah Anderson",
  counterpartName: null,
  offeringTitle: "Deep work",
  appointmentType: "WEBINAR",
  isExtraSession: false,
  typeLabel: null,
  startsAt: STARTS_AT,
  endsAt: null,
  baseEndsAt: null,
  durationMinutes: null,
  extendedSeconds: 0,
  extensionsUsed: 0,
  organizationId: null,
  fallbackTitle: "Meeting",
  isHost: true,
};

function Room({ waits }: { waits: boolean }) {
  const stage = useStageControls({
    appointmentType: "WEBINAR",
    isHost: true,
    startsLiveFrom: waits ? info.startsAt : null,
    zone: "Asia/Kolkata",
  });
  return <RoomLine info={info} isHost stage={stage} waitingCount={2} />;
}

const startButton = () =>
  screen.queryByRole("button", { name: "Start the webinar" });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(STARTS_AT.getTime() - 5 * 60_000);
});
afterEach(() => vi.useRealTimers());

describe("the Start button", () => {
  it("waits for the booked start for a co-host, says why and when, then appears", () => {
    render(<Room waits />);
    expect(startButton()).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Only Hannah can start the webinar before 4:45 PM IST. You can start it from then. 2 people are waiting.",
    );

    act(() => void vi.advanceTimersByTime(5 * 60_000));
    expect(startButton()).toBeEnabled();
  });

  it("is there early for the plan's host", () => {
    render(<Room waits={false} />);
    expect(startButton()).toBeEnabled();
  });

  it("shows the server's refusal with the time when this device's clock runs ahead", async () => {
    vi.setSystemTime(STARTS_AT.getTime() + 1_000);
    global.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "Only the host can start this session before its booked time.",
        reason: "before_start",
        startsAt: STARTS_AT.toISOString(),
      }),
    })) as unknown as typeof fetch;
    render(<Room waits />);
    await act(async () => void fireEvent.click(startButton()!));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description:
          "Only the host can start this session before its booked time. You can start it from 4:45 PM IST.",
      }),
    );
  });
});
