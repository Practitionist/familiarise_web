/**
 * The join hook classifies a failed join and re-runs it by itself only when the
 * provider is the cause; a typed refusal is a verdict, not a failure.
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
import { act, renderHook } from "@testing-library/react";

import { MAX_PROVIDER_AUTO_RETRIES } from "../../app/meetings/[id]/join-failure";

const callInstance = vi.hoisted(() => ({
  get: vi.fn(() => Promise.resolve()),
  join: vi.fn(() => Promise.resolve()),
}));
const client = vi.hoisted(() => ({ call: vi.fn(() => callInstance) }));

vi.mock("@stream-io/video-react-sdk", async () => ({
  ...(await vi.importActual<typeof import("@stream-io/video-react-sdk")>(
    "@stream-io/video-react-sdk",
  )),
  useStreamVideoClient: () => client,
}));
vi.mock("../../lib/stream/media-teardown", () => ({
  leaveCallAndReleaseMedia: () => Promise.resolve(),
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("../../actions/stream/meetings/meeting.action", () => ({
  provisionAppointmentMeeting: vi.fn(),
}));

import { useGetCallById } from "../../app/meetings/[id]/hooks/useGetCallById";

const answer = (status: number, body: Record<string, unknown> = {}) => {
  const response = {
    ok: status < 400,
    status,
    json: () => Promise.resolve(body),
    clone: () => response,
  };
  return Promise.resolve(response);
};

let fetchMock: Mock;

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useGetCallById failure handling", () => {
  it("blames our own reduced-service mode, not the video provider, and does not retry", async () => {
    fetchMock.mockImplementation(() =>
      answer(503, {
        error: "Writes are temporarily unavailable during maintenance",
        phase: "DEGRADED",
      }),
    );

    const { result } = renderHook(() => useGetCallById("c1"));
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(result.current.failure?.kind).toBe("maintenance");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a provider outage by itself with backoff, then recovers", async () => {
    fetchMock
      .mockImplementationOnce(() => answer(503, { error: "down" }))
      .mockImplementationOnce(() =>
        answer(200, { callType: "default", callId: "c1", role: "host" }),
      );

    const { result } = renderHook(() => useGetCallById("c1"));
    await settle();

    expect(result.current.failure?.kind).toBe("provider_unavailable");
    expect(result.current.isCallLoading).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.failure).toBeNull();
    expect(result.current.call).not.toBeNull();
  });

  it("stops retrying on its own after the capped budget", async () => {
    fetchMock.mockImplementation(() => answer(503, { error: "down" }));

    const { result } = renderHook(() => useGetCallById("c1"));
    await settle();
    for (let i = 0; i < MAX_PROVIDER_AUTO_RETRIES + 2; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
    }

    expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_PROVIDER_AUTO_RETRIES);
    expect(result.current.failure?.kind).toBe("provider_unavailable");

    // A person's retry restarts the budget.
    act(() => result.current.retryJoin());
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2 + MAX_PROVIDER_AUTO_RETRIES);
  });

  it("surfaces an unrecognised server fault as unknown and never retries it by itself", async () => {
    fetchMock.mockImplementation(() => answer(500, { error: "boom" }));

    const { result } = renderHook(() => useGetCallById("c1"));
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(result.current.failure?.kind).toBe("unknown");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementationOnce(() =>
      answer(200, { callType: "default", callId: "c1", role: "host" }),
    );
    act(() => result.current.retryJoin());
    await settle();
    expect(result.current.failure).toBeNull();
  });

  it("hands the room the time a co-host may start from, as the join answered it", async () => {
    const startsLiveFrom = "2027-01-14T03:30:00.000Z";
    fetchMock.mockImplementation(() =>
      answer(200, {
        callType: "default",
        callId: "c1",
        role: "host",
        coPresenter: true,
        startsLiveFrom,
      }),
    );

    const { result } = renderHook(() => useGetCallById("c1"));
    await settle();

    expect(result.current.access).toMatchObject({
      role: "host",
      startsLiveFrom,
    });
  });

  it("treats a typed refusal as access, not as a failure", async () => {
    fetchMock.mockImplementation(() =>
      answer(403, { error: "Too early", code: "TOO_EARLY" }),
    );

    const { result } = renderHook(() => useGetCallById("c1"));
    await settle();

    expect(result.current.failure).toBeNull();
    expect(result.current.access?.code).toBe("TOO_EARLY");
  });

  it("classifies a thrown Stream get() on a full call", async () => {
    fetchMock.mockImplementation(() =>
      answer(200, { callType: "default", callId: "c1", role: "participant" }),
    );
    callInstance.get.mockRejectedValueOnce(
      new Error("call participant limit reached"),
    );

    const { result } = renderHook(() => useGetCallById("c1"));
    await settle();

    expect(result.current.failure?.kind).toBe("room_full");
  });
});
