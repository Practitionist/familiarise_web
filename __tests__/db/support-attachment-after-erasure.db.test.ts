/**
 * An erased person gets no new support upload, on real Postgres: a grant that
 * overlaps their erasure waits for it and is refused, and an upload they never
 * confirmed is tombstoned so a late confirm fails. Staff may still add evidence.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import { untilLockWaiter } from "./booking/harness";
import { seedCase, seedUser } from "./seed";

const mockInfo: { before: (() => Promise<void>) | null } = vi.hoisted(() => ({
  before: null,
}));
vi.mock("../../lib/supabase-storage-core", async () => {
  const core = (
    await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
      "../fixtures/fake-object-storage",
    )
  ).fakeStorageCore;
  type Api = ReturnType<ReturnType<typeof core.adminStorage>["from"]>;
  // The fake keeps no content type; a confirm needs the one the upload declared.
  const withType = (api: Api): Api => ({
    ...api,
    info: async (path: string) => {
      await mockInfo.before?.();
      const found = await api.info(path);
      return found.data
        ? {
            data: { ...found.data, contentType: "application/pdf" },
            error: null,
          }
        : found;
    },
  });
  return {
    ...core,
    adminStorage: () => ({
      from: (bucket: string) => withType(core.adminStorage().from(bucket)),
    }),
  };
});
vi.mock("../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../lib/rate-limit")>(
    "../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
const mockCaller = vi.hoisted(() => ({ id: "", role: "USER" }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({
    session: { user: { id: mockCaller.id, role: mockCaller.role } },
  }),
}));

import {
  POST,
  PUT,
} from "../../app/api/support/cases/[caseId]/attachments/route";
import { scrubSupportPiiTx } from "../../lib/support/erasure";

const BUCKET = "support-attachments";
const FILE = {
  originalName: "receipt.pdf",
  mimeType: "application/pdf",
  fileSize: PDF_BYTES.length,
};

beforeEach(() => {
  fakeStorage.reset();
  mockInfo.before = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

const params = (caseId: string) => ({ params: Promise.resolve({ caseId }) });

async function call(
  handler: typeof POST,
  caseId: string,
  caller: { userId: string; role: string },
  body: object,
) {
  mockCaller.id = caller.userId;
  mockCaller.role = caller.role;
  const res = await handler(
    new NextRequest(
      `http://localhost/api/support/cases/${caseId}/attachments`,
      {
        method: handler === POST ? "POST" : "PUT",
        body: JSON.stringify(body),
      },
    ),
    params(caseId),
  );
  return { status: res.status, body: await res.json() };
}

const attachmentsOf = (caseId: string) =>
  prisma.supportCaseAttachment.findMany({
    where: { caseId },
    select: { id: true, completedAt: true, deletedAt: true },
  });

it("a grant that overlaps the uploader's erasure waits for it and is refused", async () => {
  const requester = await seedUser();
  const { id: caseId } = await seedCase(requester.userId);

  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  let begun!: () => void;
  const stamped = new Promise<void>((resolve) => (begun = resolve));
  const erasure = prisma.$transaction(
    async (tx) => {
      await tx.user.update({
        where: { id: requester.userId },
        data: { erasedAt: new Date() },
      });
      begun();
      await held;
    },
    { timeout: 20_000 },
  );
  await stamped;
  const granted = call(POST, caseId, requester, FILE);
  const waited = await Promise.race([
    untilLockWaiter().then(() => true),
    granted.then(() => false),
  ]).finally(finish);
  await erasure;

  expect(waited).toBe(true);
  expect(await granted).toEqual({
    status: 404,
    body: { error: "Not found" },
  });
  expect(await attachmentsOf(caseId)).toEqual([]);
  expect(fakeStorage.calls).toEqual([]);
});

it("an upload confirmed after its uploader's scrub stays unconfirmed and tombstoned", async () => {
  const requester = await seedUser();
  const { id: caseId } = await seedCase(requester.userId);
  const granted = await call(POST, caseId, requester, FILE);
  expect(granted.status).toBe(201);
  const [pending] = await attachmentsOf(caseId);
  fakeStorage.put(BUCKET, `support-cases/${caseId}/${pending.id}`, PDF_BYTES);
  mockInfo.before = async () => {
    mockInfo.before = null;
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: requester.userId },
        data: { erasedAt: new Date() },
      });
      await scrubSupportPiiTx(tx, requester.userId);
    });
  };

  const confirmed = await call(PUT, caseId, requester, {
    attachmentId: pending.id,
  });

  expect(confirmed.status).toBe(409);
  expect(await attachmentsOf(caseId)).toEqual([
    { id: pending.id, completedAt: null, deletedAt: expect.any(Date) },
  ]);
});

it("staff still add evidence to a case whose requester was erased", async () => {
  const requester = await seedUser();
  const staff = await seedUser("STAFF");
  const { id: caseId } = await seedCase(requester.userId);
  await prisma.user.update({
    where: { id: requester.userId },
    data: { erasedAt: new Date() },
  });

  const granted = await call(POST, caseId, staff, FILE);

  expect(granted.status).toBe(201);
  expect(await attachmentsOf(caseId)).toEqual([
    { id: granted.body.data.id, completedAt: null, deletedAt: null },
  ]);
});
