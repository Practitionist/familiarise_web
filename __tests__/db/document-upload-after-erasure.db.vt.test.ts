/**
 * Once either party of a booking has been erased, its documents take no new
 * file, on real Postgres: no upload URL, no commit of one handed out before
 * the erasure, and no commit that overlaps the erasure's own transaction. The
 * learner can still withdraw their own file waiting for review after the expert's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import { untilLockWaiter } from "./booking/harness";
import { seedConsultationRoom, type Room } from "./stream/harness-rooms.vt";

vi.mock(
  "../../lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
        "../fixtures/fake-object-storage",
      )
    ).fakeStorageCore,
);
vi.mock("../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../lib/rate-limit")>(
    "../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
const mockCaller = vi.hoisted(() => ({ id: "" }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: mockCaller.id } } }),
}));

import { POST as requestUploadUrl } from "../../app/api/appointments/[appointmentId]/documents/upload-url/route";
import { POST as review } from "../../app/api/appointments/[appointmentId]/documents/[documentId]/review/route";
import { DELETE as removeDocument } from "../../app/api/appointments/[appointmentId]/documents/[documentId]/route";
import { commitDocumentUpload } from "../../lib/documents/upload-pipeline";
import { readDocumentWorkspace } from "../../lib/documents/workspace";

const FILE = {
  originalName: "notes.pdf",
  mimeType: "application/pdf",
  fileSize: PDF_BYTES.length,
};
type Side = "learner" | "expert";
const sides: [Side, Side][] = [
  ["learner", "expert"],
  ["expert", "learner"],
];

beforeEach(() => {
  fakeStorage.reset();
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

const idOf = (room: Room, side: Side) =>
  side === "expert" ? room.hostId : room.learnerId;

async function askForUploadUrl(room: Room, uploader: Side) {
  mockCaller.id = idOf(room, uploader);
  const res = await requestUploadUrl(
    new Request("http://localhost/x", {
      method: "POST",
      body: JSON.stringify(FILE),
    }),
    { params: Promise.resolve({ appointmentId: room.appointmentId }) },
  );
  return { status: res.status, body: await res.json() };
}

/** A grant with its bytes already in staging, as the browser leaves them before it commits. */
async function stagedGrant(room: Room, uploader: Side): Promise<string> {
  const { status, body } = await askForUploadUrl(room, uploader);
  expect(status).toBe(200);
  fakeStorage.put("upload-staging", `documents/${body.storagePath}`, PDF_BYTES);
  return body.storagePath;
}

const erase = (room: Room, side: Side) =>
  prisma.user.update({
    where: { id: idOf(room, side) },
    data: { erasedAt: new Date() },
  });

const commit = (room: Room, uploader: Side, storagePath: string) =>
  commitDocumentUpload({
    appointmentId: room.appointmentId,
    userId: idOf(room, uploader),
    input: { ...FILE, storagePath },
  });

const documentsOf = (room: Room) =>
  prisma.appointmentDocument.count({
    where: { appointmentId: room.appointmentId },
  });

describe.each(sides)("after the %s's erasure", (erased, uploader) => {
  it(`hands the ${uploader} no upload URL`, async () => {
    const room = await seedConsultationRoom();
    await erase(room, erased);

    const { status, body } = await askForUploadUrl(room, uploader);

    expect(status).toBe(409);
    expect(body.code).toBe("DOCUMENTS_CLOSED");
    expect(fakeStorage.calls).toEqual([]);
  });

  it(`refuses the ${uploader}'s commit of an earlier upload URL and keeps no copy`, async () => {
    const room = await seedConsultationRoom();
    const storagePath = await stagedGrant(room, uploader);
    await erase(room, erased);

    await expect(commit(room, uploader, storagePath)).rejects.toMatchObject({
      code: "DOCUMENTS_CLOSED",
    });

    expect(await documentsOf(room)).toBe(0);
    expect(fakeStorage.keys("documents")).toEqual([]);
  });
});

/** Runs `write` while the learner's erasure holds its transaction open, then lets that commit first. */
async function duringErasure<T>(
  room: Room,
  write: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  let begun!: () => void;
  const stamped = new Promise<void>((resolve) => (begun = resolve));
  const erasure = prisma.$transaction(
    async (tx) => {
      await tx.user.update({
        where: { id: room.learnerId },
        data: { erasedAt: new Date() },
      });
      begun();
      await held;
    },
    { timeout: 20_000 },
  );
  await stamped;
  const written = Promise.allSettled([write()]);
  const waited = await Promise.race([
    untilLockWaiter().then(() => true),
    written.then(() => false),
  ]).finally(finish);
  await erasure;
  expect(waited).toBe(true);
  return (await written)[0];
}

it("a commit that overlaps the erasure waits for it and is refused", async () => {
  const room = await seedConsultationRoom();
  const storagePath = await stagedGrant(room, "expert");

  const outcome = await duringErasure(room, () =>
    commit(room, "expert", storagePath),
  );

  expect(outcome).toMatchObject({
    status: "rejected",
    reason: { code: "DOCUMENTS_CLOSED" },
  });
  expect(await documentsOf(room)).toBe(0);
  expect(fakeStorage.keys("documents")).toEqual([]);
});

it("an expert's reply file that overlaps the erasure waits for it and is refused", async () => {
  const room = await seedConsultationRoom();
  const question = await prisma.appointmentDocument.create({
    data: {
      appointmentId: room.appointmentId,
      fileName: "q.pdf",
      originalName: "q.pdf",
      fileSize: 8,
      mimeType: "application/pdf",
      storagePath: `appointments/${room.appointmentId}/consultee-x/${randomUUID()}.pdf`,
      uploadedByRole: "LEARNER",
      reviewStatus: "PENDING",
    },
  });
  const storagePath = await stagedGrant(room, "expert");

  const outcome = await duringErasure(room, () =>
    review(
      new Request("http://localhost/x", {
        method: "POST",
        body: JSON.stringify({
          reviewStatus: "APPROVED",
          reply: { ...FILE, storagePath },
        }),
      }),
      {
        params: Promise.resolve({
          appointmentId: room.appointmentId,
          documentId: question.id,
        }),
      },
    ).then(async (res) => ({ status: res.status, body: await res.json() })),
  );

  expect(outcome).toMatchObject({
    status: "fulfilled",
    value: { status: 409, body: { code: "DOCUMENTS_CLOSED" } },
  });
  expect(await documentsOf(room)).toBe(1);
  expect(fakeStorage.keys("documents")).toEqual([]);
});

const fileOf = (
  room: Room,
  by: "LEARNER" | "EXPERT",
  reviewStatus: "PENDING" | "APPROVED" = "PENDING",
) =>
  prisma.appointmentDocument.create({
    data: {
      appointmentId: room.appointmentId,
      fileName: "f.pdf",
      originalName: "f.pdf",
      fileSize: 8,
      mimeType: "application/pdf",
      storagePath: `appointments/${room.appointmentId}/x/${randomUUID()}.pdf`,
      uploadedByRole: by,
      reviewStatus,
    },
  });

async function remove(room: Room, caller: Side, documentId: string) {
  mockCaller.id = idOf(room, caller);
  const res = await removeDocument(
    new Request("http://localhost/x", { method: "DELETE" }),
    {
      params: Promise.resolve({
        appointmentId: room.appointmentId,
        documentId,
      }),
    },
  );
  return { status: res.status, body: await res.json() };
}

const withdrawOffered = async (room: Room) =>
  (await readDocumentWorkspace(
    room.appointmentId,
    room.learnerId,
  ))!.threads[0]!.allowedActions.includes("withdraw_latest");

describe("after the expert's erasure", () => {
  it("the learner withdraws their own file waiting for review", async () => {
    const room = await seedConsultationRoom();
    const file = await fileOf(room, "LEARNER");
    await erase(room, "expert");

    expect(await withdrawOffered(room)).toBe(true);
    expect(await remove(room, "learner", file.id)).toMatchObject({
      status: 200,
    });
    expect(
      await prisma.appointmentDocument.findUniqueOrThrow({
        where: { id: file.id },
        select: { deletedAt: true, deletedById: true, removalReason: true },
      }),
    ).toEqual({
      deletedAt: expect.any(Date),
      deletedById: room.learnerId,
      removalReason: "USER_REQUEST",
    });
  });

  it("a file the expert already reviewed stays", async () => {
    const room = await seedConsultationRoom();
    const file = await fileOf(room, "LEARNER", "APPROVED");
    await erase(room, "expert");

    expect(await withdrawOffered(room)).toBe(false);
    expect(await remove(room, "learner", file.id)).toMatchObject({
      status: 409,
      body: { code: "DOCUMENT_NOT_DELETABLE" },
    });
  });
});

it("after the learner's erasure the expert still cannot delete a shared file", async () => {
  const room = await seedConsultationRoom();
  const file = await fileOf(room, "EXPERT");
  await erase(room, "learner");

  expect(await remove(room, "expert", file.id)).toMatchObject({
    status: 409,
    body: { code: "DOCUMENTS_CLOSED" },
  });
});
