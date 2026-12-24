/** Two overlapping commits of one verification upload write one row; real Postgres, disposable CI database only. */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { commitVerificationUpload } from "../../lib/verification/document-upload";
import { seedUser } from "./seed";

let arrived = vi.hoisted(() => 0);
let releaseBoth: () => void = vi.hoisted(() => () => undefined);
const bothArrived = vi.hoisted(
  () =>
    new Promise<void>((resolve) => {
      releaseBoth = resolve;
    }),
);

// Both commits pass the byte check together, so neither sees the other's row before its transaction.
vi.mock("../../lib/documents/storage-verify", () => ({
  verifyDirectUploadedObject: vi.fn(async () => {
    arrived += 1;
    if (arrived === 2) releaseBoth();
    await bothArrived;
    return {
      ok: true,
      fileName: "degree.pdf",
      fileSize: 1024,
      mimeType: "application/pdf",
    };
  }),
}));

// Each commit claims and publishes its own fresh copies; storage itself is never reached.
const mockDiscarded: string[] = vi.hoisted(() => []);
vi.mock("../../lib/supabase-storage-core", () => ({
  supabaseAdmin: {
    storage: {
      from: () => ({
        copy: async (_from: string, to: string) => ({
          data: { path: to },
          error: null,
        }),
      }),
    },
  },
  ensureBucketExists: async () => true,
  deleteAsset: async (bucket: string, key: string) => {
    if (bucket === "documents") mockDiscarded.push(key);
    return true;
  },
}));

it("answers the second commit with the first commit's row and deletes the other copy", async () => {
  const { userId } = await seedUser("USER", "consultant");
  const storagePath = `verification/${userId}/${randomUUID()}.pdf`;
  const input = {
    originalName: "degree.pdf",
    mimeType: "application/pdf" as const,
    storagePath,
  };

  const [first, second] = await Promise.all([
    commitVerificationUpload(userId, input),
    commitVerificationUpload(userId, input),
  ]);

  expect(first.ok && second.ok).toBe(true);
  const rows = await prisma.profileVerificationDocument.findMany({
    where: { storagePath: { startsWith: storagePath.replace(/pdf$/, "") } },
    select: { id: true },
  });
  expect(rows).toHaveLength(1);
  expect(first.ok && first.document.id).toBe(rows[0]?.id);
  expect(second.ok && second.document.id).toBe(rows[0]?.id);
  expect(mockDiscarded).toHaveLength(1);
  expect(mockDiscarded[0]).not.toBe(first.ok && first.document.storagePath);
});
