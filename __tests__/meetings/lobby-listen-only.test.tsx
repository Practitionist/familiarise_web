/**
 * A viewer of a webinar or class may not publish, so their lobby tests no
 * microphone and never says it can hear them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

const room = vi.hoisted(() => ({
  capabilities: [] as string[],
  camera: { disable: vi.fn(), toggle: vi.fn(), select: vi.fn() },
  microphone: {
    enable: vi.fn(),
    disable: vi.fn(),
    toggle: vi.fn(),
    select: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { timezone: "UTC" } } }),
}));
vi.mock("@/lib/stream/audio-level", () => ({
  createMicLevelMeter: () => () => {},
  SPEAKING_THRESHOLD: 0.1,
}));
vi.mock("@/app/meetings/[id]/session-info", () => ({
  formatScheduledAt: () => null,
  formatTimeOfDay: () => null,
  sessionHeading: () => "Session",
  sessionSubheading: () => null,
  useSessionInfo: () => ({
    typeLabel: null,
    startsAt: null,
    durationMinutes: 0,
  }),
  useSessionClock: () => ({ phase: "in-progress", status: null }),
}));
vi.mock("@/app/meetings/[id]/hooks/useRecordingNotice", () => ({
  useRecordingNotice: () => ({ status: "loading", notice: null }),
}));
vi.mock("@/app/meetings/[id]/host-live-ping", () => ({
  pingHostLive: vi.fn(),
}));
vi.mock("@stream-io/video-react-sdk", () => ({
  CallingState: {},
  OwnCapability: { SEND_AUDIO: "send-audio" },
  useCall: () => ({ cid: "default:c1", id: "c1", state: {} }),
  VideoPreview: () => null,
  useCallStateHooks: () => ({
    useMicrophoneState: () => ({
      isEnabled: true,
      mediaStream: undefined,
      hasBrowserPermission: true,
      devices: [],
      microphone: room.microphone,
    }),
    useCameraState: () => ({
      isEnabled: false,
      devices: [],
      camera: room.camera,
    }),
    useCallEndedAt: () => undefined,
    useOwnCapabilities: () => room.capabilities,
  }),
}));

import MeetingSetup from "@/app/meetings/[id]/components/MeetingSetup";

const lobby = () =>
  render(
    <MeetingSetup
      setIsSetupComplete={vi.fn()}
      meetingId="c1"
      role="participant"
      onCallEnded={vi.fn()}
    />,
  );

beforeEach(() => {
  room.capabilities = ["join-call", "read-call", "create-reaction"];
});

describe("a listen-only viewer's lobby", () => {
  it("opens no microphone and offers no microphone or camera check", async () => {
    lobby();

    await waitFor(() => expect(room.microphone.disable).toHaveBeenCalled());
    expect(room.microphone.enable).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /mic/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /camera/i })).toBeNull();
    expect(screen.queryByText(/we can hear you|say something/i)).toBeNull();
    expect(screen.queryByText(/audio only/i)).toBeNull();
    expect(
      screen.getByText(
        "You'll join to listen and watch. Raise your hand in the room to ask to speak.",
      ),
    ).toBeInTheDocument();
  });

  it("is not given to someone who may speak", async () => {
    room.capabilities = ["join-call", "read-call", "send-audio"];
    lobby();

    await waitFor(() => expect(room.microphone.enable).toHaveBeenCalled());
    expect(
      screen.getByRole("button", { name: "Mic on", pressed: true }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/listen and watch/i)).toBeNull();
  });
});
