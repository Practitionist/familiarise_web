/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { polledDeletionOutcome } from "@/lib/compliance/erasure/stream-deletion";
import {
  readStreamDeletionTask,
  startChannelHardDelete,
  streamHoldsDeletedChannel,
} from "@/lib/stream/deletion-task";
import { fakes, resetFakes } from "../fixtures/chat-channel-harness.vt";

vi.mock(
  "@/lib/stream-client",
  async () =>
    (
      await vi.importActual<
        typeof import("../fixtures/chat-channel-harness.vt")
      >("../fixtures/chat-channel-harness.vt")
    ).streamClientModule,
);

const CID = "messaging:dm-1";
const NOW = new Date("2026-12-22T00:00:00Z");
const notFound = () =>
  Object.assign(new Error("task not found"), { code: 16, status: 404 });

beforeEach(resetFakes);

describe("a Stream delete task", () => {
  it.each([
    ["pending", { state: "running", status: "pending" }, "held"],
    ["running", { state: "running", status: "running" }, "held"],
    ["completed", { state: "completed" }, "sent"],
    ["failed", { state: "failed", cause: "no reason given" }, "failed"],
  ])(
    "%s reads the same for a chat and an erasure",
    async (status, task, kind) => {
      fakes.getTask.mockResolvedValue({ status });

      await expect(readStreamDeletionTask("t1")).resolves.toEqual(task);
      await expect(polledDeletionOutcome("t1", NOW)).resolves.toMatchObject({
        kind,
      });
    },
  );

  it.each([
    ["an error", { [CID]: { status: "error", error: "boom" } }, "boom"],
    ["an error beside ok", { [CID]: { status: "ok", error: "boom" } }, "boom"],
    ["status error", { [CID]: { status: "error" } }, "error"],
    ["status failed", { [CID]: { status: "failed", error: "" } }, "failed"],
    ["a bare error status", { [CID]: "error" }, "error"],
    [
      "an error for the second item",
      { "messaging:a": { status: "ok" }, [CID]: { error: "boom" } },
      "boom",
    ],
  ])("completed with %s failed", async (_name, result, cause) => {
    fakes.getTask.mockResolvedValue({ status: "completed", result });

    await expect(readStreamDeletionTask("t1")).resolves.toEqual({
      state: "failed",
      cause: expect.stringContaining(cause),
    });
    await expect(polledDeletionOutcome("t1", NOW)).resolves.toMatchObject({
      kind: "failed",
      payload: { failedStreamTaskId: "t1" },
    });
  });

  it.each([
    ["no result", undefined],
    ["a null result", null],
    ["ok", { [CID]: { status: "ok" } }],
    ["an empty error", { [CID]: { status: "ok", error: "" } }],
    ["a bare ok", { [CID]: "ok" }],
    ["entries of another shape", { count: 1, items: [CID], [CID]: null }],
    ["fields of another type", { [CID]: { status: 7, error: null } }],
    ["a list", [1, 2]],
    ["a text", "done"],
  ])("completed with %s stays completed", async (_name, result) => {
    fakes.getTask.mockResolvedValue({ status: "completed", result });

    await expect(readStreamDeletionTask("t1")).resolves.toEqual({
      state: "completed",
    });
  });

  it("Stream no longer knows is neither done nor failed for a chat, and never settles an erasure", async () => {
    fakes.getTask.mockRejectedValue(notFound());

    await expect(readStreamDeletionTask("t1")).resolves.toEqual({
      state: "unknown",
    });
    await expect(polledDeletionOutcome("t1", NOW)).resolves.toEqual({
      kind: "failed",
      error: expect.stringContaining("no longer knows"),
    });
  });

  it("is an error while Stream cannot answer", async () => {
    fakes.getTask.mockRejectedValue(new Error("Stream 503"));

    await expect(readStreamDeletionTask("t1")).rejects.toThrow("Stream 503");
  });

  it("must be named when a delete starts", async () => {
    fakes.deleteChannels.mockResolvedValue({ result: {} });

    await expect(startChannelHardDelete(CID)).rejects.toThrow("no task");
  });
});

describe("a channel Stream lists as deleted", () => {
  it("is asked for by its cid at the deleted-channels endpoint", async () => {
    fakes.post.mockResolvedValue({ channels: [{ cid: CID }] });

    await expect(streamHoldsDeletedChannel(CID)).resolves.toBe(true);
    expect(fakes.post).toHaveBeenCalledWith(
      "https://stream.test/api/v2/chat/channels/deleted",
      { filter_conditions: { cid: { $in: [CID] } }, limit: 1 },
    );
  });

  it("is gone when the list is empty, and unknown when the answer has another shape", async () => {
    await expect(streamHoldsDeletedChannel(CID)).resolves.toBe(false);

    fakes.post.mockResolvedValue({ results: [] });
    await expect(streamHoldsDeletedChannel(CID)).rejects.toThrow();
  });
});
