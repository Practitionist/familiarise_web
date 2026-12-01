/**
 * @jest-environment node
 */

/** The list asks the playback rule about each participant-scope row and strips the preview of a row it refuses. */

const mockFindMany = jest.fn();
const mockPlayback = jest.fn();
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    recording: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      count: jest.fn(async () => 2),
    },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  },
}));
jest.mock("../../lib/stream/recording-slots", () => ({
  playbackAccess: (...args: unknown[]) => mockPlayback(...args),
}));

import { listRecordingsScoped } from "../../lib/api/scope/list-recordings";

const row = (id: string, appointmentId: string, status = "AVAILABLE") => ({
  id,
  status,
  thumbnailUrl: `https://cdn.example/${id}.jpg`,
  previewClipUrl: `https://cdn.example/${id}.mp4`,
  previewClipDuration: 30,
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
    "%s: keeps the preview of a row the viewer could play and strips the rest",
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
        previewClipUrl: "https://cdn.example/playable.mp4",
      });
      // A row the viewer cannot play is still listed, without its media.
      expect(items[1]).toMatchObject({
        id: "refused",
        thumbnailUrl: null,
        previewClipUrl: null,
        previewClipDuration: null,
      });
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
