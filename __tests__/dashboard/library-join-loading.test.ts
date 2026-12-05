/**
 * @jest-environment node
 */

/**
 * The three Library loaders read their nested trees in one statement each, and
 * join loading must not change what a nested list's consumer sees first.
 */

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { count: jest.fn(), findMany: jest.fn() },
    user: { findMany: jest.fn() },
    planMaterial: { findMany: jest.fn() },
    recording: { findMany: jest.fn() },
    digitalProductPurchase: { findMany: jest.fn() },
  },
}));
jest.mock("../../lib/digital-products/buyer-files", () => ({
  readBuyerFiles: jest.fn(async () => new Map()),
}));

import prisma from "../../lib/prisma";
import { readDigitalProductLibrary } from "../../lib/data/digital-product-library";
import { readDocumentLibrary } from "../../lib/data/document-library";
import { readRecordingLibrary } from "../../lib/data/recording-library";
import { parseLibraryQuery } from "../../lib/library/library-query";

const db = prisma as unknown as {
  appointment: { count: jest.Mock; findMany: jest.Mock };
  user: { findMany: jest.Mock };
  planMaterial: { findMany: jest.Mock };
  recording: { findMany: jest.Mock };
  digitalProductPurchase: { findMany: jest.Mock };
};

const query = parseLibraryQuery(() => null);

beforeEach(() => {
  jest.clearAllMocks();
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

it("reads the Everyone recordings page in one joined statement, first session first", async () => {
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
          take: 1,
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
