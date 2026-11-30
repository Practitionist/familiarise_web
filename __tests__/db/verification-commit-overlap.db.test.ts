/** Two overlapping commits of one verification upload write one row; real Postgres, disposable CI database only. */
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { commitVerificationUpload } from "../../lib/verification/document-upload";
import { seedUser } from "./seed";

let arrived = 0;
let releaseBoth: () => void = () => undefined;
const bothArrived = new Promise<void>((resolve) => {
  releaseBoth = resolve;
});

// Both commits pass the byte check together, so neither sees the other's row before its transaction.
jest.mock("../../lib/documents/storage-verify", () => ({
  verifyDirectUploadedObject: jest.fn(async () => {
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

it("answers the second commit with the first commit's row", async () => {
  const { userId } = await seedUser("CONSULTANT");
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
    where: { storagePath },
    select: { id: true },
  });
  expect(rows).toHaveLength(1);
  expect(first.ok && first.document.id).toBe(rows[0]?.id);
  expect(second.ok && second.document.id).toBe(rows[0]?.id);
});
