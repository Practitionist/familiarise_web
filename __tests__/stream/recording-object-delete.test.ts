/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const deleteR2Object = vi.hoisted(() => vi.fn());
const listR2Keys = vi.hoisted(() => vi.fn());
let r2Configured = vi.hoisted(() => false);

vi.mock("../../lib/storage/r2-client", () => ({
  createR2PresignedGetUrl: vi.fn(),
  deleteR2Object: (...args: unknown[]) => deleteR2Object(...args),
  listR2Keys: (...args: unknown[]) => listR2Keys(...args),
  isR2Configured: () => r2Configured,
}));

vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import {
  deleteRecordingAssets,
  deleteRecordingObject,
} from "../../lib/stream/recording-storage";
import { streamLogger } from "../../lib/stream-logger";
import type { RunFailureReporter } from "../../lib/observability/run-failures";

beforeEach(() => vi.clearAllMocks());

it.each(["result", "throw"])(
  "delegates an R2 %s failure to the invocation reporter",
  async (mode) => {
    const error = new Error("R2 unavailable");
    if (mode === "throw") deleteR2Object.mockRejectedValueOnce(error);
    else
      deleteR2Object.mockResolvedValueOnce({
        success: false,
        error: error.message,
      });
    const reporter: RunFailureReporter = { add: vi.fn(), flush: vi.fn() };
    await expect(deleteRecordingObject("object-a", reporter)).resolves.toEqual({
      success: false,
      error: error.message,
    });
    expect(reporter.add).toHaveBeenCalledTimes(1);
    expect(reporter.flush).not.toHaveBeenCalled();
    expect(streamLogger.error).not.toHaveBeenCalled();
  },
);

describe("deleteRecordingAssets", () => {
  it("deletes the R2 copy", async () => {
    deleteR2Object.mockResolvedValue({ success: true });

    await expect(
      deleteRecordingAssets({
        id: "rec-1",
        storagePath: "recordings/rec-1/a.mp4",
      }),
    ).resolves.toEqual({ success: true });
    expect(deleteR2Object).toHaveBeenCalledWith({
      key: "recordings/rec-1/a.mp4",
    });
  });

  it("fails and sweeps nothing further when the R2 delete fails", async () => {
    deleteR2Object.mockResolvedValue({
      success: false,
      error: "R2 DELETE failed",
    });
    const result = await deleteRecordingAssets({
      id: "rec-1",
      storagePath: "recordings/rec-1/a.mp4",
    });
    expect(result).toEqual({ success: false, error: "R2 DELETE failed" });
    expect(listR2Keys).not.toHaveBeenCalled();
  });

  it("sweeps every object under the recording's prefix and fails while any survives", async () => {
    r2Configured = true;
    listR2Keys.mockResolvedValue({
      keys: [
        "recordings/rec-1/attempt-1.mp4",
        "recordings/rec-1/attempt-2.mp4",
      ],
      truncated: false,
    });
    deleteR2Object
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, error: "R2 DELETE failed" });
    const reporter: RunFailureReporter = { add: vi.fn(), flush: vi.fn() };

    const result = await deleteRecordingAssets(
      { id: "rec-1", storagePath: null },
      reporter,
    );

    expect(listR2Keys).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: "recordings/rec-1/" }),
    );
    expect(deleteR2Object).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
    expect(reporter.add).toHaveBeenCalledTimes(1);
    expect(streamLogger.error).not.toHaveBeenCalled();
    r2Configured = false;
  });

  it("fails while a fresh listing still finds an object under the prefix after the sweep", async () => {
    r2Configured = true;
    listR2Keys
      .mockResolvedValueOnce({
        keys: ["recordings/rec-1/attempt-1.mp4"],
        truncated: false,
      })
      .mockResolvedValueOnce({
        keys: ["recordings/rec-1/attempt-2.mp4"],
        truncated: false,
      });
    deleteR2Object.mockResolvedValue({ success: true });

    const result = await deleteRecordingAssets(
      { id: "rec-1", storagePath: null },
      { add: vi.fn(), flush: vi.fn() },
    );

    expect(result.success).toBe(false);
    r2Configured = false;
  });
});
