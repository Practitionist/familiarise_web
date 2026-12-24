/**
 * @vitest-environment node
 */

/**
 * #1580 §4 E2E — every recording start answered 500 because the request named
 * `recording_type: "default"`. In @stream-io/node-sdk the recording type is a
 * PATH segment of `/recordings/{recording_type}/start` and Stream accepts only
 * `composite | individual | raw` (the values its own recording events carry), so
 * "default" was refused and no recording has been startable since 2026-08-15.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const startRecording = vi.hoisted(() =>
  vi.fn(async function (_req?: Record<string, unknown>) {
    return {
      duration: "1ms",
    };
  }),
);
vi.mock("../../lib/stream-client", () => ({
  getStreamVideoClient: () => ({
    video: { call: () => ({ startRecording }) },
  }),
  withStreamCircuitBreaker: (op: () => unknown) => op(),
}));

// Loaded up front so that transforming the module graph does not count against a test's timeout.
import "../../lib/stream/recording-service";

describe("RecordingService.startRecording", () => {
  it("starts a composite recording, a type Stream actually accepts", async () => {
    const { RecordingService } =
      await import("../../lib/stream/recording-service");
    const result = await RecordingService.startRecording(
      "default:slot-1",
      "user-1",
    );

    expect(result).toEqual({ success: true });
    expect(startRecording).toHaveBeenCalledTimes(1);
    const arg = startRecording.mock.calls[0]?.[0] as
      Record<string, unknown> | undefined;
    expect(arg?.recording_type).toBe("composite");
  });
});
