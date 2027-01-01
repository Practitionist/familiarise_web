/**
 * @vitest-environment node
 */

/** The list asks the playback rule about each participant-scope row and strips the thumbnail of a row it refuses. */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockPlayback = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    recording: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      count: vi.fn(async () => 2),
    },
    // No session's verdict is open.
    appointmentOccurrence: { findMany: vi.fn(async () => []) },
    supportCase: { findMany: vi.fn(async () => []) },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  },
}));
vi.mock("../../lib/stream/recording-slots", () => ({
  playbackAccess: (...args: unknown[]) => mockPlayback(...args),
}));

import { listRecordingsScoped } from "../../lib/api/scope/list-recordings";

const row = (id: string, appointmentId: string, status = "AVAILABLE") => ({
  id,
  status,
  thumbnailUrl: `https://cdn.example/${id}.jpg`,
  meeting: {
    id: `m-${id}`,
    occurrence: {
      ordinal: 2,
      appointment: {
        id: appointmentId,
        appointmentType: "CLASS",
        organizationId: null,
      },
    },
  },
});

beforeEach(() => {
  mockFindMany.mockReset();
  mockPlayback.mockReset();
});

describe("listRecordingsScoped: previews follow playback", () => {
  it.each([["personal"], ["orgMember"]] as const)(
    "%s: keeps the thumbnail of a row the viewer could play and strips the rest",
    async (kind) => {
      mockFindMany.mockResolvedValue([
        row("playable", "a-1"),
        row("refused", "a-2", "EXPIRED"),
      ]);
      mockPlayback.mockResolvedValue(
        new Map([
          ["playable", { allowed: true }],
          ["refused", { allowed: false, code: "FORBIDDEN" }],
        ]),
      );
      const scope =
        kind === "personal"
          ? ({ kind } as const)
          : ({ kind, orgId: "org-1", userId: "learner-1" } as const);

      const { items } = await listRecordingsScoped({
        scope,
        userId: "learner-1",
      });

      expect(mockPlayback).toHaveBeenCalledWith("learner-1", [
        { id: "playable", appointmentId: "a-1", ordinal: 2, expired: false },
        { id: "refused", appointmentId: "a-2", ordinal: 2, expired: true },
      ]);
      expect(items[0]).toMatchObject({
        id: "playable",
        thumbnailUrl: "https://cdn.example/playable.jpg",
      });
      // A row the viewer cannot play is still listed, without its thumbnail.
      expect(items[1]).toMatchObject({ id: "refused", thumbnailUrl: null });
    },
  );

  it.each([["org"], ["all"]] as const)(
    "%s: reads metadata only and asks no playback question",
    async (kind) => {
      mockFindMany.mockResolvedValue([]);
      const scope =
        kind === "org"
          ? ({ kind, orgId: "org-1" } as const)
          : ({ kind } as const);

      await listRecordingsScoped({ scope, userId: "operator-1" });

      expect(mockPlayback).not.toHaveBeenCalled();
      expect(mockFindMany.mock.calls[0][0].select).not.toHaveProperty(
        "thumbnailUrl",
      );
    },
  );
});
