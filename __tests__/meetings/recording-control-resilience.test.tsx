/**
 * One transient recording-info failure must not remove the host's Record
 * button, and a start that never gets its socket event must not leave the
 * button spinning.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import * as React from "react";
import {
  act,
  render,
  renderHook,
  screen,
  fireEvent,
} from "@testing-library/react";

const toast = vi.hoisted(() => vi.fn());
const handlers = vi.hoisted(() => new Map<string, () => void>());
const call = vi.hoisted(() => ({
  id: "call-1",
  get: vi.fn(() => Promise.resolve()),
  on: vi.fn((event: string, handler: () => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  }),
  state: { recording: false },
}));

vi.mock("../../components/ui/use-toast", () => ({
  toast: (...args: unknown[]) => toast(...args),
  useToast: () => ({ toast }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "host" } } }),
}));
vi.mock("@stream-io/video-react-sdk", () => ({
  useCall: () => call,
  useCallStateHooks: () => ({
    useCallCustomData: () => ({ appointmentType: "CONSULTATION" }),
  }),
}));

import RecordingControls, {
  RECORDING_ACK_TIMEOUT_MS,
} from "../../app/meetings/[id]/components/RecordingControls";
import { useMeetingRecording } from "../../app/meetings/[id]/hooks/useMeetingRecording";

const reply = (status: number, body: Record<string, unknown> = {}) =>
  Promise.resolve({
    ok: status < 400,
    status,
    json: () => Promise.resolve(body),
  });

let fetchMock: Mock;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  handlers.clear();
  call.state.recording = false;
  call.get.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("useMeetingRecording", () => {
  it("keeps the flag it already knew through a 5xx and a network error, then recovers", async () => {
    fetchMock
      .mockImplementationOnce(() =>
        reply(200, { meetingId: "m1", recordingEnabled: true }),
      )
      .mockImplementationOnce(() => reply(503))
      .mockImplementationOnce(() => Promise.reject(new TypeError("offline")))
      .mockImplementation(() =>
        reply(200, { meetingId: "m1", recordingEnabled: true }),
      );

    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useMeetingRecording(id),
      { initialProps: { id: "call-1" } },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.recordingEnabled).toBe(true);

    // A re-read (the call id rotates on rejoin) that then fails transiently.
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(() => reply(503))
      .mockImplementationOnce(() => Promise.reject(new TypeError("offline")))
      .mockImplementation(() =>
        reply(200, { meetingId: "m1", recordingEnabled: true }),
      );
    rerender({ id: "call-1-r2" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.recordingEnabled).toBe(true);
    expect(result.current.meetingId).toBe("m1");
    expect(result.current.error).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.error).toBeNull();
  });

  it("retries a first-load 5xx until it learns the flag", async () => {
    fetchMock
      .mockImplementationOnce(() => reply(500))
      .mockImplementation(() =>
        reply(200, { meetingId: "m1", recordingEnabled: true }),
      );

    const { result } = renderHook(() => useMeetingRecording("call-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.recordingEnabled).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(result.current.recordingEnabled).toBe(true);
  });

  it("treats a 404 as a verdict and does not retry it", async () => {
    fetchMock.mockImplementation(() => reply(404, { error: "none" }));

    const { result } = renderHook(() => useMeetingRecording("call-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(result.current.recordingEnabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("RecordingControls loading fallback", () => {
  it("re-reads the call and releases the button when no recording event arrives", async () => {
    fetchMock.mockImplementation(() => reply(200));
    render(
      <RecordingControls
        meetingId="m1"
        recordingEnabled
        showOnlyButton
        isHost
      />,
    );
    const button = screen.getByTitle("Start Recording") as HTMLButtonElement;

    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.disabled).toBe(true);

    call.state.recording = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECORDING_ACK_TIMEOUT_MS + 100);
    });

    expect(call.get).toHaveBeenCalledTimes(1);
    expect(
      (screen.getByTitle("Stop Recording") as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("starts the acknowledgement wait only after the POST is accepted", async () => {
    let accept: (v: unknown) => void = () => {};
    fetchMock.mockImplementation(
      () => new Promise((resolve) => (accept = resolve)),
    );
    render(
      <RecordingControls
        meetingId="m1"
        recordingEnabled
        showOnlyButton
        isHost
      />,
    );
    const button = screen.getByTitle("Start Recording") as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(button);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECORDING_ACK_TIMEOUT_MS + 100);
    });
    expect(call.get).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);

    await act(async () => {
      accept({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECORDING_ACK_TIMEOUT_MS + 100);
    });
    expect(call.get).toHaveBeenCalledTimes(1);
  });

  it("keeps the button pending and re-reads when the call refresh fails", async () => {
    fetchMock.mockImplementation(() => reply(200));
    call.get.mockImplementationOnce(() => Promise.reject(new Error("down")));
    render(
      <RecordingControls
        meetingId="m1"
        recordingEnabled
        showOnlyButton
        isHost
      />,
    );
    const button = screen.getByTitle("Start Recording") as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(button);
    });
    call.state.recording = true;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECORDING_ACK_TIMEOUT_MS + 100);
    });
    expect(call.get).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECORDING_ACK_TIMEOUT_MS + 100);
    });
    expect(call.get).toHaveBeenCalledTimes(2);
    expect(
      (screen.getByTitle("Stop Recording") as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});

describe("the recording sign", () => {
  it("shows no clock: one started at join reads wrong for a late joiner", async () => {
    call.state.recording = true;
    const { container } = render(
      <RecordingControls
        meetingId="m1"
        recordingEnabled
        showOnlyIndicator
        isHost={false}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
    });

    expect(container.textContent).toBe("Recording");
  });
});
