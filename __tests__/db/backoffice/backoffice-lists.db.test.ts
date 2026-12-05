/**
 * The back-office Recordings and Products filters on real Postgres: "needs
 * attention" selects exactly its three cases, and the reported and taken-down
 * filters and per-product counts read the relation rows they name.
 */
import { randomUUID } from "node:crypto";

jest.mock("../../../lib/stream/recording-retention", () => ({
  recordingRetentionLabels: async () => new Map(),
}));
jest.mock("../../../lib/stream/recording-transfer-service", () => ({
  MAX_TRANSFER_ATTEMPTS: 12,
}));

import prisma from "../../../lib/prisma";
import {
  productsWhere,
  readProductDetail,
  readProducts,
} from "../../../lib/backoffice/products-read";
import {
  readRecordings,
  recordingsWhere,
} from "../../../lib/backoffice/recordings-read";
import { seedHost } from "../booking/harness";
import { seedUser } from "../seed";
import { seedConsultationRoom } from "../stream/harness-rooms";

const DAY = 24 * 60 * 60_000;

describe("recordings needs attention", () => {
  it("selects failed rows, uncopied rows whose Stream copy lapses within 3 days, and uncopied rows near the attempt cap", async () => {
    const room = await seedConsultationRoom(3);
    const now = new Date();
    const make = async (data: {
      status:
        | "READY"
        | "TRANSFERRING"
        | "AVAILABLE"
        | "FAILED"
        | "EXPIRED"
        | "PROCESSING";
      expiresInDays?: number;
      attempts?: number;
    }) => {
      const row = await prisma.recording.create({
        data: {
          title: "Database tier recording",
          recordingUrl: "",
          durationInMinutes: 60,
          recordedAt: room.startsAt,
          meetingId: room.meetingId,
          status: data.status,
          // A PLATFORM row that is not EXPIRED must name its object (Recording_storage_and_publish_check).
          ...(data.status === "AVAILABLE"
            ? {
                storageType: "PLATFORM" as const,
                storagePath: `recordings/db-tier-${randomUUID()}/attempt-1.mp4`,
              }
            : { storageType: "STREAM_S3" as const }),
          transferAttempts: data.attempts ?? 0,
          streamUrlExpiresAt:
            data.expiresInDays === undefined
              ? null
              : new Date(now.getTime() + data.expiresInDays * DAY),
        },
        select: { id: true },
      });
      return row.id;
    };
    const failed = await make({ status: "FAILED" });
    const readyLapsing = await make({ status: "READY", expiresInDays: 2 });
    const copyingLapsing = await make({
      status: "TRANSFERRING",
      expiresInDays: 1,
    });
    const nearCap = await make({
      status: "READY",
      expiresInDays: 10,
      attempts: 10,
    });
    await make({ status: "READY", expiresInDays: 10, attempts: 9 });
    await make({ status: "AVAILABLE", expiresInDays: 1, attempts: 11 });
    await make({ status: "EXPIRED", expiresInDays: -1, attempts: 12 });
    await make({ status: "PROCESSING" });

    const picked = await prisma.recording.findMany({
      where: {
        AND: [
          { meetingId: room.meetingId },
          recordingsWhere(
            {
              attention: true,
              status: undefined,
              storage: undefined,
              origin: undefined,
            },
            now,
          ),
        ],
      },
      select: { id: true },
    });
    expect(picked.map((r) => r.id).sort()).toEqual(
      [failed, readyLapsing, copyingLapsing, nearCap].sort(),
    );

    const { rows } = await readRecordings(
      {
        filters: {
          attention: true,
          status: "FAILED",
          storage: "STREAM_S3",
          origin: "STREAM",
        },
        page: 1,
      },
      now,
    );
    const mine = rows.find((r) => r.id === failed);
    expect(mine).toMatchObject({
      attention: "FAILED",
      session: { type: "CONSULTATION", title: "Database tier consultation" },
      host: { id: room.hostId },
    });
  });
});

describe("products filters", () => {
  it("finds a product by an open report or a takedown, and counts only open reports and succeeded sales", async () => {
    const host = await seedHost();
    const reporter = await seedUser("CONSULTEE");
    const tag = randomUUID();
    const product = await prisma.digitalProduct.create({
      data: {
        consultantProfileId: host.consultantProfileId,
        title: `Database tier product ${tag}`,
        slug: `db-tier-${tag}`,
        description: "A product",
        category: "DOCUMENT",
        pricePaise: BigInt(0),
        status: "PUBLISHED",
      },
      select: { id: true },
    });
    const quiet = await prisma.digitalProduct.create({
      data: {
        consultantProfileId: host.consultantProfileId,
        title: `Database tier quiet ${tag}`,
        slug: `db-tier-quiet-${tag}`,
        description: "Another",
        category: "DOCUMENT",
        pricePaise: BigInt(0),
        status: "PUBLISHED",
      },
      select: { id: true },
    });
    await prisma.digitalProductReport.createMany({
      data: [
        { productId: product.id, reporterId: reporter.userId, reason: "Spam" },
        {
          productId: product.id,
          reporterId: reporter.userId,
          reason: "Old",
          resolvedAt: new Date(),
        },
        {
          productId: quiet.id,
          reporterId: reporter.userId,
          reason: "Settled",
          resolvedAt: new Date(),
        },
      ],
    });
    await prisma.digitalProductAsset.createMany({
      data: [
        {
          productId: product.id,
          storageKey: `products/${product.id}/a/${tag}-1.pdf`,
          originalName: "guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: BigInt(2048),
          status: "VERIFIED",
        },
        {
          productId: product.id,
          storageKey: `products/${product.id}/b/${tag}-2.pdf`,
          originalName: "draft.pdf",
          mimeType: "application/pdf",
          sizeBytes: BigInt(4096),
          status: "REJECTED",
          rejectReason: "Not a PDF",
        },
      ],
    });

    const ids = async (filters: Parameters<typeof productsWhere>[0]) =>
      (
        await prisma.digitalProduct.findMany({
          where: {
            AND: [
              { id: { in: [product.id, quiet.id] } },
              productsWhere(filters),
            ],
          },
          select: { id: true },
        })
      ).map((p) => p.id);
    const none = {
      status: undefined,
      category: undefined,
      reported: false,
      takenDown: false,
      reviewReported: false,
    };
    expect(await ids({ ...none, reported: true })).toEqual([product.id]);
    expect(await ids({ ...none, takenDown: true })).toEqual([]);

    await prisma.digitalProduct.update({
      where: { id: quiet.id },
      data: { takenDownAt: new Date(), status: "ARCHIVED" },
    });
    expect(await ids({ ...none, takenDown: true })).toEqual([quiet.id]);

    const { rows } = await readProducts({
      filters: { ...none, reported: true },
      page: 1,
    });
    expect(rows.find((r) => r.id === product.id)).toMatchObject({
      fileCount: 1,
      totalBytes: 2048,
      openReports: 1,
      purchases: 0,
    });

    const detail = await readProductDetail(product.id);
    expect(detail?.files.map((f) => f.originalName).sort()).toEqual([
      "draft.pdf",
      "guide.pdf",
    ]);
    expect(detail?.reports).toHaveLength(2);
    expect(JSON.stringify(detail)).not.toContain("products/");
    expect(await readProductDetail(randomUUID())).toBeNull();
  });
});
