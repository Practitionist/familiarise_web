/** @jest-environment node */
/**
 * Replacing a material byte-checks only a claim of a staged object: another
 * material's key is never a commit path, so the check can never delete it.
 */
import { handleReplaceMaterial } from "@/app/api/plans/shared/materials-handler";
import prisma from "@/lib/prisma";
import { deletePlanMaterial } from "@/lib/supabase";

interface Row {
  id: string;
  storagePath: string;
  originalName: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
}

const FOLDER = "plans/consultation-plans/plan-1";
const PATH_A = `${FOLDER}/aaaaaaaa-2222-4333-8444-555555555555.pdf`;
const PATH_B = `${FOLDER}/bbbbbbbb-2222-4333-8444-555555555555.pdf`;
const PATH_FRESH = `${FOLDER}/cccccccc-2222-4333-8444-555555555555.png`;
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e]);

let mockRows: Row[];
const mockRemove = jest.fn(async (..._args: unknown[]) => ({
  data: [],
  error: null,
}));
const mockUpdateMany = jest.fn(async (..._args: unknown[]) => ({ count: 1 }));
const mockCopy = jest.fn(
  async (
    ..._args: unknown[]
  ): Promise<{
    data: { path: string } | null;
    error: { status: number; statusCode: string } | null;
  }> => ({ data: { path: "claimed" }, error: null }),
);
const mockDeleteAsset = jest.fn(async (..._args: unknown[]) => true);
const mockInfo = jest.fn(
  async (
    ..._args: unknown[]
  ): Promise<{
    data: { size: number } | null;
    error: { status: number; statusCode: string } | null;
  }> => ({ data: { size: 100 }, error: null }),
);

const row = (id: string, storagePath: string): Row => ({
  id,
  storagePath,
  originalName: `${id}.pdf`,
  fileName: storagePath.split("/").at(-1) ?? storagePath,
  fileSize: 100,
  mimeType: "application/pdf",
});
const byId = (id: string) => mockRows.find((r) => r.id === id) ?? null;
const byPath = (storagePath: unknown) =>
  mockRows.filter((r) => r.storagePath === storagePath);

jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    planMaterial: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        const found = byId(where.id);
        return found
          ? {
              storagePath: found.storagePath,
              originalName: found.originalName,
              consultationPlan: {
                id: "plan-1",
                consultantProfile: { id: "expert-profile", userId: "expert" },
                organizationId: null,
              },
              subscriptionPlan: null,
              webinarPlan: null,
              classPlan: null,
            }
          : null;
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) =>
        byId(where.id),
      ),
      findFirst: jest.fn(
        async ({ where }: { where: { storagePath?: string } }) =>
          byPath(where.storagePath)[0] ?? null,
      ),
      count: jest.fn(
        async ({ where }: { where: { storagePath?: string } }) =>
          byPath(where.storagePath).length,
      ),
    },
    $transaction: jest.fn(async (run: (tx: object) => Promise<unknown>) =>
      run({ planMaterial: { updateMany: mockUpdateMany } }),
    ),
  },
}));
jest.mock("@/lib/auth-server", () => ({
  getSession: jest.fn(async () => ({ user: { id: "expert" } })),
}));
jest.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: jest.fn(async () => {
    throw new Error("Unexpected org access");
  }),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: jest.fn(async () => null),
  documentCommitLimiter: {},
  documentUploadLimiter: {},
}));
jest.mock("@/lib/supabase", () => ({
  deletePlanMaterial: jest.fn(async () => true),
}));
jest.mock("@/lib/supabase-storage-core", () => ({
  generateStorageFileName: jest.fn(),
  deleteAsset: (...args: unknown[]) => mockDeleteAsset(...args),
  supabaseAdmin: {
    storage: {
      from: () => ({
        info: (...args: unknown[]) => mockInfo(...args),
        createSignedUrl: async () => ({
          data: { signedUrl: "https://storage.test/signed" },
          error: null,
        }),
        remove: (...args: unknown[]) => mockRemove(...args),
        copy: (...args: unknown[]) => mockCopy(...args),
      }),
    },
  },
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("@/lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));

/** PUT for material B claiming a PNG; every stored object is really a PDF. */
function replaceB(storagePath: string) {
  return handleReplaceMaterial(
    new Request("http://localhost/api/plans/materials/material-b", {
      method: "PUT",
      body: JSON.stringify({
        storagePath,
        originalName: "swap.png",
        mimeType: "image/png",
        fileSize: 100,
      }),
    }),
    "material-b",
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRows = [row("material-a", PATH_A), row("material-b", PATH_B)];
  jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(PDF_BYTES));
});
afterEach(() => {
  jest.restoreAllMocks();
});

it("finds no staged object for another material's key and never touches its object", async () => {
  mockCopy.mockImplementationOnce(async () => ({
    data: null,
    error: { status: 404, statusCode: "404" },
  }));
  const response = await replaceB(PATH_A);
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ code: "STORAGE_MISSING" });
  expect(mockCopy).toHaveBeenCalledWith(
    `documents/${PATH_A}`,
    expect.stringContaining(".claim-"),
    { destinationBucket: "upload-staging" },
  );
  expect(mockInfo).not.toHaveBeenCalled();
  expect(mockRemove).not.toHaveBeenCalled();
  expect(mockDeleteAsset).not.toHaveBeenCalled();
  expect(deletePlanMaterial).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(mockUpdateMany).not.toHaveBeenCalled();
  expect(byId("material-a")?.storagePath).toBe(PATH_A);
});

it("replays the material's own current path without touching storage", async () => {
  const response = await replaceB(PATH_B);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    data: { id: "material-b", storagePath: PATH_B },
  });
  expect(mockRemove).not.toHaveBeenCalled();
  expect(deletePlanMaterial).not.toHaveBeenCalled();
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

it("still refuses a fresh upload whose bytes disagree with its type and deletes only its staged object", async () => {
  const response = await replaceB(PATH_FRESH);
  expect(response.status).toBe(415);
  expect(await response.json()).toMatchObject({
    code: "UNSUPPORTED_FILE_TYPE",
  });
  const claim = String(mockCopy.mock.calls[0]![1]);
  expect(mockRemove).toHaveBeenCalledWith([claim]);
  expect(mockDeleteAsset.mock.calls).toEqual([
    ["upload-staging", `documents/${PATH_FRESH}`],
    ["upload-staging", claim],
  ]);
  expect(mockUpdateMany).not.toHaveBeenCalled();
});
