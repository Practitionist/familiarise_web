/**
 * @vitest-environment jsdom
 *
 * The recording question in the lobby and in the call: what each person is shown, and that
 * what every control sends is what the consent route parses.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import {
  consentRequestSchema,
  type RecordingNotice,
} from "@/lib/stream/recording-consent-contract";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "me" } } }),
}));
const mockCall = vi.hoisted(() => ({
  id: "call-1",
  on: vi.fn(() => () => {}),
  requestPermissions: vi.fn(async () => undefined),
  microphone: { disable: vi.fn(async () => undefined) },
  state: { recording: true },
}));
let mockCapabilities: string[] = vi.hoisted(() => []);
vi.mock("@stream-io/video-react-sdk", () => ({
  OwnCapability: { SEND_AUDIO: "send-audio", SEND_VIDEO: "send-video" },
  useCall: () => mockCall,
  useCallStateHooks: () => ({
    useCallCustomData: () => ({}),
    useOwnCapabilities: () => mockCapabilities,
    useIsCallLive: () => true,
    useCallSettings: () => ({ backstage: { enabled: true } }),
  }),
}));

import {
  RecordingConsentNotice,
  silentLobbyText,
} from "@/app/meetings/[id]/components/RecordingConsentNotice";
import RecordingControls from "@/app/meetings/[id]/components/RecordingControls";
import {
  AskToSpeakDialog,
  StageRequestList,
} from "@/app/meetings/[id]/components/StageControls";
import { useStageControls } from "@/app/meetings/[id]/components/useStageControls";
import {
  STOP_RETRY_MS,
  useRecordingNotice,
} from "@/app/meetings/[id]/hooks/useRecordingNotice";

/** The bar's hand, the question before it and the host's list, on the room's own stage hook. */
function StageControls(props: Parameters<typeof useStageControls>[0]) {
  const stage = useStageControls(props);
  return (
    <>
      {stage.needsStageRequest && (
        <button data-testid="raise-hand-button" onClick={stage.toggleHand}>
          Hand
        </button>
      )}
      <AskToSpeakDialog stage={stage} />
      <StageRequestList stage={stage} />
    </>
  );
}

const LEARNER: RecordingNotice = {
  required: true,
  regime: "ONE_TO_ONE",
  audience: "LEARNER",
  noticeVersion: 2,
  decision: null,
  canChange: true,
  stopPending: false,
};
const SPEAKER: RecordingNotice = {
  ...LEARNER,
  regime: "GROUP",
  audience: "SPEAKER",
};
const VIEWER: RecordingNotice = { ...SPEAKER, audience: "VIEWER" };

let server: RecordingNotice | null;
let refuseWith: string | null;
/** Stream has not confirmed a no yet. */
let unconfirmed: boolean;
/** What the server asks now, when it differs from the notice the page read. */
let current: RecordingNotice | null;
const posted: unknown[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mockCall.state.recording = true;
  mockCapabilities = [];
  server = null;
  refuseWith = null;
  unconfirmed = false;
  current = null;
  posted.length = 0;
  global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") {
      return { ok: server !== null, json: async () => server };
    }
    if (refuseWith) {
      return { ok: false, json: async () => ({ error: refuseWith }) };
    }
    const { decision, noticeVersion } = consentRequestSchema.parse(
      JSON.parse(String(init.body)),
    );
    if (current && noticeVersion !== current.noticeVersion) {
      return {
        ok: false,
        json: async () => ({ error: "Please read it again.", notice: current }),
      };
    }
    posted.push(decision);
    server = { ...(server ?? LEARNER), decision };
    const recordingStopped =
      server.audience === "LEARNER" &&
      decision === "DECLINED" &&
      !unconfirmed &&
      mockCall.state.recording;
    return {
      ok: true,
      json: async () => ({
        ...server,
        canChange: !recordingStopped,
        recordingStopped,
        stopPending: unconfirmed && decision === "DECLINED",
      }),
    };
  }) as unknown as typeof fetch;
});

const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
};

describe("in the lobby", () => {
  beforeEach(() => {
    mockCall.state.recording = false;
  });
  const Lobby = () => {
    const choice = useRecordingNotice("call-1");
    return (
      <>
        <RecordingConsentNotice choice={choice} />
        <p data-testid="silent-lobby">{silentLobbyText(choice.notice)}</p>
      </>
    );
  };
  const lobby = () => render(<Lobby />);

  it("tells a host or speaker a recording keeps silent how to be heard, and a viewer to raise a hand", async () => {
    server = SPEAKER;
    lobby();
    await screen.findByRole("button", { name: "Allow recording" });
    const silent = screen.getByTestId("silent-lobby");
    expect(silent).toHaveTextContent("until you allow recording");
    await press("Allow recording");
    expect(silent).toHaveTextContent("turn on your microphone once you join");
    expect(silentLobbyText(VIEWER)).toMatch(/Raise your hand/);
  });

  it("offers a yes and a no that look the same, and saves either", async () => {
    server = LEARNER;
    lobby();
    const allow = await screen.findByRole("button", {
      name: "Allow recording",
    });
    const refuse = screen.getByRole("button", { name: "Don't record me" });
    expect(allow.className).toBe(refuse.className);

    await press("Don't record me");
    await press("Allow recording");
    expect(posted).toEqual(["DECLINED", "GRANTED"]);
    expect(allow).toHaveAttribute("aria-pressed", "true");
  });

  it("says so when the question did not load", async () => {
    lobby();
    expect(await screen.findByRole("status")).toHaveTextContent(
      "We could not load the recording choice",
    );
  });

  it("shows the current question when the page asked an older one, and takes the answer to that", async () => {
    server = { ...LEARNER, noticeVersion: 1 };
    current = LEARNER;
    lobby();
    fireEvent.click(
      await screen.findByRole("button", { name: "Allow recording" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Please read it again.",
    );
    expect(posted).toEqual([]);

    await press("Allow recording");
    expect(posted).toEqual(["GRANTED"]);
  });

  it("asks nothing where nothing is recorded", async () => {
    server = { ...LEARNER, required: false };
    lobby();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.queryByText("This session may be recorded")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("in the call", () => {
  function Room({ isHost = false }: { isHost?: boolean }) {
    const choice = useRecordingNotice("call-1");
    return (
      <>
        <RecordingControls
          meetingId="m-1"
          recordingEnabled
          showOnlyIndicator
          isHost={isHost}
          choice={choice}
        />
        <StageControls
          appointmentType={
            server?.regime === "GROUP" ? "WEBINAR" : "CONSULTATION"
          }
          isHost={isHost}
          recordingChoice={choice}
        />
      </>
    );
  }
  const NOT_RECORDED = "You are not being recorded";

  it("a 1:1 learner stops and discards the recording, and cannot undo that", async () => {
    server = { ...LEARNER, decision: "GRANTED" };
    render(<Room />);
    expect(await screen.findByText("Stop recording me")).toBeInTheDocument();
    expect(screen.queryByText(NOT_RECORDED)).toBeNull();

    await press("Stop recording me");
    await press("Stop and discard");
    expect(posted).toEqual(["DECLINED"]);
    expect(toast).toHaveBeenCalledWith({
      title: "Recording stopped",
      description: "It will be discarded at your request.",
    });
    expect(screen.queryByText("Allow recording")).toBeNull();
  });

  it("the second host of a 1:1 leaves the recording without discarding it", async () => {
    server = { ...LEARNER, audience: "HOST", decision: "GRANTED" };
    render(<Room isHost />);
    fireEvent.click(await screen.findByText("Stop recording me"));
    expect(screen.queryByText(/discarded/)).toBeNull();
    await press("Stop recording me");
    expect(posted).toEqual(["DECLINED"]);
    expect(toast).toHaveBeenCalledWith({ title: "You are not being recorded" });
    expect(await screen.findByText("Allow recording")).toBeInTheDocument();
  });

  it("shows the server's reason when the recording could not be changed", async () => {
    server = { ...SPEAKER, decision: "GRANTED" };
    refuseWith = "Please leave the call while we investigate.";
    render(<Room />);
    fireEvent.click(await screen.findByText("Stop recording me"));
    await press("Stop recording me");
    expect(toast).toHaveBeenCalledWith({
      title: "Could not stop recording you",
      description: refuseWith,
      variant: "destructive",
    });
  });

  it("never claims that someone is not recorded when their answer could not be read", async () => {
    render(<Room />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We could not check whether you are recorded.",
    );
    expect(screen.queryByText(NOT_RECORDED)).toBeNull();

    server = { ...SPEAKER, decision: "GRANTED" };
    await press("Check again");
    expect(await screen.findByText("Stop recording me")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a read that overlaps an answer never replaces it", async () => {
    let choice!: ReturnType<typeof useRecordingNotice>;
    const Probe = () => {
      choice = useRecordingNotice("call-1");
      return null;
    };
    server = { ...SPEAKER, decision: "GRANTED" };
    render(<Probe />);
    await waitFor(() => expect(choice.status).toBe("ready"));

    let answerRead!: (value: unknown) => void;
    (global.fetch as Mock).mockImplementationOnce(
      () => new Promise((resolve) => (answerRead = resolve)),
    );
    const before = server;
    act(() => choice.reload());
    await act(async () => void (await choice.decide("DECLINED")));
    await act(async () => answerRead({ ok: true, json: async () => before }));
    expect(choice.notice?.decision).toBe("DECLINED");
  });

  it("a no that Stream has not confirmed is said to be open, and asked again until it is", async () => {
    server = { ...LEARNER, decision: "GRANTED" };
    unconfirmed = true;
    render(<Room />);
    fireEvent.click(await screen.findByText("Stop recording me"));
    vi.useFakeTimers();
    try {
      await press("Stop and discard");
      expect(screen.getByRole("alert")).toHaveTextContent(
        "the recording has not stopped yet",
      );
      expect(screen.queryByText(NOT_RECORDED)).toBeNull();
      expect(toast).not.toHaveBeenCalled();

      await act(async () => vi.advanceTimersByTimeAsync(STOP_RETRY_MS));
      expect(posted).toHaveLength(2);
      unconfirmed = false;
      await act(async () => vi.advanceTimersByTimeAsync(STOP_RETRY_MS));
      expect(posted).toEqual(["DECLINED", "DECLINED", "DECLINED"]);
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(3 * STOP_RETRY_MS));
      expect(posted).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a no whose reply was lost is read back, and still shown as open", async () => {
    server = { ...LEARNER, decision: "GRANTED" };
    render(<Room />);
    fireEvent.click(await screen.findByText("Stop recording me"));
    (global.fetch as Mock).mockImplementationOnce(async () => {
      server = {
        ...LEARNER,
        decision: "DECLINED",
        canChange: false,
        stopPending: true,
      };
      throw new TypeError("network");
    });
    await press("Stop and discard");
    expect(await screen.findByText(/has not stopped yet/)).toBeInTheDocument();
  });

  it("a co-host who has not said yes is told so, and allows it from the call", async () => {
    server = SPEAKER;
    render(<Room isHost />);
    expect(await screen.findByText(NOT_RECORDED)).toBeInTheDocument();
    fireEvent.click(screen.getByText("Allow recording"));
    await press("Allow recording");
    expect(posted).toEqual(["GRANTED"]);
    expect(screen.queryByText(NOT_RECORDED)).toBeNull();
  });

  it("switches the microphone off when a silent host or speaker gets their voice back", async () => {
    server = SPEAKER;
    const { rerender } = render(<Room isHost />);
    await screen.findByText("Allow recording");
    expect(mockCall.microphone.disable).not.toHaveBeenCalled();

    mockCapabilities = ["send-audio", "send-video"];
    rerender(<Room isHost />);

    expect(mockCall.microphone.disable).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({
      title: "You can be heard now.",
      description: "Turn on your microphone to speak.",
    });
  });

  it("a silent speaker is offered the recording choice, not a raised hand", async () => {
    server = SPEAKER;
    render(<Room />);
    expect(await screen.findByText("Allow recording")).toBeInTheDocument();
    expect(screen.queryByTestId("raise-hand-button")).toBeNull();
  });

  it("a viewer says yes before their hand goes up, and only once", async () => {
    server = VIEWER;
    render(<Room />);
    expect(await screen.findByText(NOT_RECORDED)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("raise-hand-button"));
    expect(mockCall.requestPermissions).not.toHaveBeenCalled();
    await press("Allow and raise hand");
    expect(posted).toEqual(["GRANTED"]);
    expect(mockCall.requestPermissions).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId("raise-hand-button"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("raise-hand-button"));
    });
    expect(mockCall.requestPermissions).toHaveBeenCalledTimes(2);
    expect(posted).toHaveLength(1);
  });
});
