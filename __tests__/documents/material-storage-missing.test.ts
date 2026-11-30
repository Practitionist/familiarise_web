/**
 * @jest-environment node
 */
/**
 * reconcile-document-storage flags a plan material whose object is gone and
 * clears the flag once the object is back, the way it does session documents.
 */

const DOCS = "appointments/a1/consultee-c1/doc.pdf";
const MATERIAL = "plans/class-plans/p1/handout.pdf";
let mockStored: string[];

jest.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    storage: {
      from: () => ({
        list: async (path: string) => ({
          data: path
            ? []
            : mockStored.map((name) => ({
                name,
                metadata: {},
                created_at: new Date().toISOString(),
              })),
          error: null,
        }),
        remove: async (paths: string[]) => ({
          data: paths.map((name) => ({ name })),
          error: null,
        }),
      }),
    },
  }),
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
  LONG_JOB_TTL_MS: 1,
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // No user was erased in the re-purge window.
    user: { findMany: jest.fn(async () => []) },
    appointmentDocument: { findMany: jest.fn(), updateMany: jest.fn() },
    planMaterial: { findMany: jest.fn(), updateMany: jest.fn() },
    profileVerificationDocument: { findMany: jest.fn(async () => []) },
    certification: { findMany: jest.fn(async () => []) },
    supportCaseAttachment: { findMany: jest.fn(async () => []) },
  },
}));

import prisma from "../../lib/prisma";
import { reconcileDocumentStorage } from "../../scripts/cleanup/reconcile-document-storage";

const document = { id: "doc-1", storagePath: DOCS, isStorageMissing: false };

function materialRow(isStorageMissing: boolean) {
  return { id: "mat-1", storagePath: MATERIAL, isStorageMissing };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest
    .mocked(prisma.appointmentDocument.findMany)
    .mockResolvedValue([document] as never);
});

it("flags a material whose object is gone, and only that material", async () => {
  mockStored = [DOCS];
  jest
    .mocked(prisma.planMaterial.findMany)
    .mockResolvedValue([materialRow(false)] as never);

  const result = await reconcileDocumentStorage();

  expect(result.missingFilesFound).toBe(1);
  expect(result.missingFilesMarked).toBe(1);
  expect(prisma.planMaterial.updateMany).toHaveBeenCalledTimes(1);
  expect(prisma.planMaterial.updateMany).toHaveBeenCalledWith({
    where: { id: { in: ["mat-1"] } },
    data: { isStorageMissing: true, missingDetectedAt: expect.any(Date) },
  });
  expect(prisma.appointmentDocument.updateMany).not.toHaveBeenCalled();
});

it("does not stamp a material that is already flagged again", async () => {
  mockStored = [DOCS];
  jest
    .mocked(prisma.planMaterial.findMany)
    .mockResolvedValue([materialRow(true)] as never);

  const result = await reconcileDocumentStorage();

  expect(result.missingFilesFound).toBe(1);
  expect(result.missingFilesMarked).toBe(0);
  expect(prisma.planMaterial.updateMany).not.toHaveBeenCalled();
});

it("clears the flag once the object is back", async () => {
  mockStored = [DOCS, MATERIAL];
  jest
    .mocked(prisma.planMaterial.findMany)
    .mockResolvedValue([materialRow(true)] as never);

  const result = await reconcileDocumentStorage();

  expect(result.missingFilesFound).toBe(0);
  expect(prisma.planMaterial.updateMany).toHaveBeenCalledWith({
    where: { id: { in: ["mat-1"] } },
    data: { isStorageMissing: false, missingDetectedAt: null },
  });
  expect(prisma.appointmentDocument.updateMany).not.toHaveBeenCalled();
});
