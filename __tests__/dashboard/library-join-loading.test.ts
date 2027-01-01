/**
 * @vitest-environment node
 */

/**
 * The three Library loaders read their nested trees in one statement each, and
 * join loading must not change what a nested list's consumer sees first.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { count: vi.fn(), findMany: vi.fn() },
    // No session's verdict is open.
    appointmentOccurrence: { findMany: vi.fn(async () => []) },
    supportCase: { findMany: vi.fn(async () => []) },
    user: { findMany: vi.fn() },
    planMaterial: { findMany: vi.fn() },
    recording: { findMany: vi.fn() },
    digitalProductPurchase: { findMany: vi.fn() },
  },
}));
vi.mock("../../lib/digital-products/buyer-files", () => ({
  readBuyerFiles: vi.fn(async () => new Map()),
}));

import prisma from "../../lib/prisma";
import { readDigitalProductLibrary } from "../../lib/data/digital-product-library";
import { readDocumentLibrary } from "../../lib/data/document-library";
import { readRecordingLibrary } from "../../lib/data/recording-library";
import { parseLibraryQuery } from "../../lib/library/library-query";

const db = prisma as unknown as {
  appointment: { count: Mock; findMany: Mock };
  user: { findMany: Mock };
  planMaterial: { findMany: Mock };
  recording: { findMany: Mock };
  digitalProductPurchase: { findMany: Mock };
};

const query = parseLibraryQuery(() => null);

beforeEach(() => {
  vi.clearAllMocks();
  db.appointment.count.mockResolvedValue(0);
  db.appointment.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
  db.planMaterial.findMany.mockResolvedValue([]);
  db.recording.findMany.mockResolvedValue([]);
  db.digitalProductPurchase.findMany.mockResolvedValue([]);
});

it("reads the document page's booking tree in one joined statement, versions oldest first", async () => {
  await readDocumentLibrary({
    userId: "u1",
    owner: { kind: "personal", side: "learner" },
    query,
  });
  expect(db.appointment.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      relationLoadStrategy: "join",
      orderBy: { createdAt: "desc" },
      select: expect.objectContaining({
        documents: expect.objectContaining({
          where: { deletedAt: null },
          orderBy: { versionNo: "asc" },
        }),
        statusHistory: expect.objectContaining({
          orderBy: { createdAt: "desc" },
          take: 1,
        }),
      }),
    }),
  );
});

it("reads the Everyone recordings page in one joined statement, sessions first to last", async () => {
  await readRecordingLibrary({
    userId: "u1",
    owner: { kind: "org", orgId: "org-1", everyone: true },
    query,
  });
  expect(db.appointment.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      relationLoadStrategy: "join",
      orderBy: { createdAt: "desc" },
      select: expect.objectContaining({
        occurrences: expect.objectContaining({
          where: { deletedAt: null },
          orderBy: { startsAt: "asc" },
        }),
      }),
    }),
  );
});

it("reads the digital product library in one joined statement, newest purchase first", async () => {
  await readDigitalProductLibrary("u1");
  expect(db.digitalProductPurchase.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      relationLoadStrategy: "join",
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
  );
});

it("reads the retention labels' recording tree in one joined statement, last live session first", async () => {
  db.recording.findMany.mockResolvedValue([]);
  const { recordingRetentionLabels } =
    await import("../../lib/stream/recording-retention");
  await recordingRetentionLabels(["rec-1"]);
  expect(db.recording.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      relationLoadStrategy: "join",
      select: expect.objectContaining({
        meeting: expect.objectContaining({
          select: expect.objectContaining({
            occurrence: expect.objectContaining({
              select: expect.objectContaining({
                appointment: expect.objectContaining({
                  select: expect.objectContaining({
                    occurrences: expect.objectContaining({
                      orderBy: { endsAt: "desc" },
                      take: 1,
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    }),
  );
});

it("reads the Everyone recording summaries in one joined statement", async () => {
  db.appointment.findMany.mockResolvedValue([
    { id: "a1", appointmentType: "CONSULTATION", occurrences: [] },
  ]);
  await readRecordingLibrary({
    userId: "u1",
    owner: { kind: "org", orgId: "org-1", everyone: true },
    query,
  });
  expect(db.recording.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ relationLoadStrategy: "join" }),
  );
});
