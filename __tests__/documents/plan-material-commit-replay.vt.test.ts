/** @vitest-environment node */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PlanMaterial } from "@prisma/client";
import {
  handleUploadMaterial,
  type PlanMaterialsConfig,
} from "../../app/api/plans/shared/materials-handler";
import prisma from "../../lib/prisma";
import { verifyDirectUploadedObject } from "../../lib/documents/storage-verify";
import { deletePlanMaterial } from "../../lib/supabase";
import { deleteAsset } from "../../lib/supabase-storage-core";
import { requireOrgAccess } from "../../lib/auth-helpers";
import { matchesWhere } from "../fixtures/fake-object-storage";

const mockCreate = vi.hoisted(() => vi.fn());
let mockUserId: string | null;
let mockOwnerId: string;
let mockPlanExists: boolean;
let mockRows: PlanMaterial[];
let mockInTransaction: boolean;
let mockMaterialCount: number;
let mockPlanOrgId: string | null;
let mockActiveExpert: boolean;
// The committing user's share lock reads no row once erasure has stamped them.
let mockCommitterErased: boolean;

function mockFindMaterial(query: { where: Record<string, unknown> }) {
  return (
    mockRows.find((row) =>
      matchesWhere(row as unknown as Record<string, unknown>, query.where),
    ) ?? null
  );
}

vi.mock("../../lib/prisma", () => {
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn(async () => (mockCommitterErased ? [] : [{ id: "x" }])),
    planMaterial: {
      findFirst: vi.fn(async (query: { where: Record<string, unknown> }) =>
        mockFindMaterial(query),
      ),
      count: vi.fn(async () => mockMaterialCount),
      aggregate: vi.fn(async function () {
        return { _max: { order: 0 } };
      }),
      create: vi.fn(async (query: unknown) => mockCreate(query)),
    },
  };
  const plan = {
    findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
      mockPlanExists
        ? {
            id: where.id,
            expertProfile: { id: "expert-profile", userId: mockOwnerId },
            organizationId: mockPlanOrgId,
          }
        : null,
    ),
  };
  return {
    __esModule: true,
    default: {
      user: {
        findUnique: vi.fn(async function () {
          return { erasedAt: null };
        }),
      },
      consultationPlan: plan,
      mentorshipPlan: plan,
      webinarPlan: plan,
      classPlan: plan,
      planMaterial: {
        findFirst: vi.fn(async (query: { where: Record<string, unknown> }) => {
          if (mockInTransaction)
            throw new Error("Global DB read inside transaction");
          return mockFindMaterial(query);
        }),
        count: vi.fn(async () => mockRows.length),
      },
      orgMembership: { count: vi.fn(async () => (mockActiveExpert ? 1 : 0)) },
      $transaction: vi.fn(
        async (run: (client: typeof tx) => Promise<unknown>) => {
          mockInTransaction = true;
          try {
            return await run(tx);
          } finally {
            mockInTransaction = false;
          }
        },
      ),
    },
  };
});
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async () =>
    mockUserId ? { user: { id: mockUserId } } : null,
  ),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi
    .fn()
    .mockRejectedValue(new Error("Unexpected org access")),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
  documentCommitLimiter: {},
  documentUploadLimiter: {},
}));
vi.mock("../../lib/documents/storage-verify", () => ({
  verifyDirectUploadedObject: vi.fn(),
}));
vi.mock("../../lib/supabase", () => ({
  deletePlanMaterial: vi.fn().mockResolvedValue(true),
}));
const mockCopy = vi.hoisted(() =>
  vi.fn(async function (_from: string, to: string) {
    return {
      data: { path: to },
      error: null,
    };
  }),
);
vi.mock("../../lib/supabase-storage-core", () => ({
  generateStorageFileName: vi.fn(),
  deleteAsset: vi.fn(async () => true),
  supabaseAdmin: {
    storage: {
      from: vi.fn((bucket: string) => {
        if (bucket !== "upload-staging") {
          throw new Error("Unexpected direct storage call");
        }
        return { copy: mockCopy };
      }),
    },
  },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const configs: PlanMaterialsConfig[] = [
  {
    planType: "consultation",
    planIdField: "consultationPlanId",
    planModel: "consultationPlan",
  },
  {
    planType: "subscription",
    planIdField: "subscriptionPlanId",
    planModel: "mentorshipPlan",
  },
  {
    planType: "webinar",
    planIdField: "webinarPlanId",
    planModel: "webinarPlan",
  },
  { planType: "class", planIdField: "classPlanId", planModel: "classPlan" },
];
const config = configs[0]!;
const GRANT = "11111111-2222-4333-8444-555555555555";
const storagePath = (type = config.planType, planId = "plan-1") =>
  `plans/${type}-plans/${planId}/${GRANT}.pdf`;
const grantPrefix = (type = config.planType) =>
  `plans/${type}-plans/plan-1/${GRANT}.`;
const body = (overrides: Record<string, unknown> = {}) => ({
  storagePath: storagePath(),
  originalName: "Handout.pdf",
  mimeType: "application/pdf",
  fileSize: 100,
  ...overrides,
});
function material(overrides: Partial<PlanMaterial> = {}): PlanMaterial {
  return {
    id: "material-1",
    fileName: "upload.pdf",
    originalName: "Handout.pdf",
    fileSize: 100,
    mimeType: "application/pdf",
    storagePath: storagePath(),
    description: null,
    order: 0,
    consultationPlanId: "plan-1",
    mentorshipPlanId: null,
    webinarPlanId: null,
    classPlanId: null,
    sessionOrdinal: null,
    classId: null,
    webinarId: null,
    isStorageMissing: false,
    organizationId: null,
    uploadedAt: new Date("2026-10-24T12:00:00Z"),
    updatedAt: new Date("2026-10-24T12:00:00Z"),
    ...overrides,
  };
}
async function commit(
  input: unknown = body(),
  target: PlanMaterialsConfig = config,
) {
  const response = await handleUploadMaterial(
    new Request("http://localhost/api/plans/materials", {
      method: "POST",
      body: JSON.stringify(input),
    }),
    "plan-1",
    target,
  );
  expect(globalThis.fetch).not.toHaveBeenCalled();
  return response;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUserId = "expert";
  mockOwnerId = "expert";
  mockPlanExists = true;
  mockRows = [];
  mockInTransaction = false;
  mockMaterialCount = 1;
  mockPlanOrgId = null;
  mockActiveExpert = false;
  mockCommitterErased = false;
  mockCreate.mockResolvedValue(material());
  vi.mocked(verifyDirectUploadedObject, { deep: true }).mockResolvedValue({
    ok: false,
    code: "STORAGE_UNAVAILABLE",
  });
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network denied"));
});
afterEach(() => {
  vi.restoreAllMocks();
});

it.each(configs)(
  "replays $planType material commits without storage or another transaction",
  async (target) => {
    mockRows = [
      material({
        consultationPlanId: null,
        [target.planIdField]: "plan-1",
        storagePath: storagePath(target.planType),
      }),
    ];
    const response = await commit(
      body({ storagePath: storagePath(target.planType) }),
      target,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { id: "material-1" } });
    expect(prisma.planMaterial.findFirst).toHaveBeenCalledWith({
      where: {
        [target.planIdField]: "plan-1",
        storagePath: { startsWith: grantPrefix(target.planType) },
      },
      select: expect.any(Object),
    });
    expect(verifyDirectUploadedObject).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(deletePlanMaterial).not.toHaveBeenCalled();
  },
);

it("replays a committed object even when storage now reports it missing", async () => {
  mockRows = [material()];
  vi.mocked(verifyDirectUploadedObject, { deep: true }).mockResolvedValue({
    ok: false,
    code: "STORAGE_MISSING",
  });
  expect((await commit()).status).toBe(200);
  expect(verifyDirectUploadedObject).not.toHaveBeenCalled();
});

it.each([
  ["signed out", null, "expert", true, 401],
  ["different owner", "outsider", "expert", true, 403],
  ["missing plan", "expert", "expert", false, 403],
])(
  "refuses %s before consulting committed material rows",
  async (_label, user, owner, exists, status) => {
    mockUserId = typeof user === "string" ? user : null;
    mockOwnerId = typeof owner === "string" ? owner : "expert";
    mockPlanExists = exists === true;
    mockRows = [material()];
    expect((await commit()).status).toBe(status);
    expect(prisma.planMaterial.findFirst).not.toHaveBeenCalled();
    expect(verifyDirectUploadedObject).not.toHaveBeenCalled();
  },
);

it.each([
  ["bad JSON shape", { originalName: "Handout.pdf" }, 400],
  ["empty file", body({ fileSize: 0 }), 400],
  ["oversized file", body({ fileSize: 11 * 1024 * 1024 }), 413],
  [
    "unsupported type",
    body({ mimeType: "text/html", originalName: "Handout.html" }),
    415,
  ],
])("validates %s before accepting a replay", async (_label, input, status) => {
  mockRows = [material()];
  expect((await commit(input)).status).toBe(status);
  expect(mockCreate).not.toHaveBeenCalled();
  expect(deletePlanMaterial).not.toHaveBeenCalled();
});

it.each([
  ["oversized", body({ fileSize: 11 * 1024 * 1024 }), 413],
  [
    "unsupported",
    body({ mimeType: "text/html", originalName: "Handout.html" }),
    415,
  ],
])(
  "preserves an unreferenced first upload refused as %s",
  async (_label, input, status) => {
    expect((await commit(input)).status).toBe(status);
    expect(deletePlanMaterial).not.toHaveBeenCalled();
    expect(verifyDirectUploadedObject).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  },
);

it("preserves an unreferenced upload when the replay lookup fails", async () => {
  vi.mocked(prisma.planMaterial.findFirst, {
    deep: true,
  }).mockRejectedValueOnce(new Error("Database unavailable"));
  expect((await commit()).status).toBe(500);
  expect(deletePlanMaterial).not.toHaveBeenCalled();
  expect(verifyDirectUploadedObject).not.toHaveBeenCalled();
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

it.each([
  ["different plan", { consultationPlanId: "plan-2" }],
  [
    "different plan type",
    { consultationPlanId: null, mentorshipPlanId: "plan-1" },
  ],
  [
    "different object",
    {
      storagePath: `plans/consultation-plans/plan-1/99999999-2222-4333-8444-555555555555.pdf`,
    },
  ],
])("does not replay a row for a %s", async (_label, fields) => {
  mockRows = [material(fields)];
  const response = await commit();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "STORAGE_UNAVAILABLE" });
  expect(verifyDirectUploadedObject).toHaveBeenCalledTimes(1);
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

it("keeps verifying first attachments before entering a transaction", async () => {
  expect((await commit()).status).toBe(503);
  expect(mockCopy).toHaveBeenCalledWith(
    `documents/${storagePath()}`,
    expect.stringMatching(
      new RegExp(`^documents/${grantPrefix()}claim-[0-9a-f-]{36}\\.pdf$`),
    ),
    { destinationBucket: "upload-staging" },
  );
  expect(verifyDirectUploadedObject).toHaveBeenCalledWith({
    bucket: "upload-staging",
    storagePath: mockCopy.mock.calls[0]![1],
    requiredPrefix: "documents/plans/consultation-plans/plan-1/",
    claimedMimeType: "application/pdf",
  });
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

it("creates a first attachment with verified storage metadata", async () => {
  vi.mocked(verifyDirectUploadedObject, { deep: true }).mockResolvedValue({
    ok: true,
    fileName: "upload.pdf",
    fileSize: 99,
    mimeType: "application/pdf",
  });
  expect((await commit()).status).toBe(201);
  expect(mockCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        storagePath: mockCopy.mock.calls[1]![1],
        consultationPlanId: "plan-1",
        fileSize: 99,
      }),
    }),
  );
  expect(deletePlanMaterial).not.toHaveBeenCalled();
});

it("attaches nothing when the committing owner is erased while the commit is in flight, and deletes its fresh copy and staged object", async () => {
  vi.mocked(verifyDirectUploadedObject, { deep: true }).mockResolvedValue({
    ok: true,
    fileName: "upload.pdf",
    fileSize: 99,
    mimeType: "application/pdf",
  });
  mockCommitterErased = true;
  expect((await commit()).status).toBe(403);
  expect(mockCreate).not.toHaveBeenCalled();
  const [[, claim], [, published]] = mockCopy.mock.calls;
  expect(vi.mocked(deleteAsset, { deep: true }).mock.calls).toEqual([
    ["upload-staging", claim],
    ["documents", published],
    ["upload-staging", `documents/${storagePath()}`],
  ]);
  expect(deletePlanMaterial).not.toHaveBeenCalled();
});

it("retains the locked replay check for a concurrent first commit", async () => {
  mockMaterialCount = 25;
  vi.mocked(verifyDirectUploadedObject, { deep: true }).mockImplementation(
    async () => {
      mockRows = [material()];
      return {
        ok: true,
        fileName: "upload.pdf",
        fileSize: 100,
        mimeType: "application/pdf",
      };
    },
  );
  const response = await commit();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { id: "material-1" } });
  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  expect(mockCreate).not.toHaveBeenCalled();
  expect(deletePlanMaterial).not.toHaveBeenCalled();
});

it("refuses the expert of an organisation's plan once no longer an active member", async () => {
  mockPlanOrgId = "org-1";
  vi.mocked(requireOrgAccess, { deep: true }).mockResolvedValueOnce({
    error: new Response(null, { status: 403 }),
  } as never);
  mockRows = [material()];
  expect((await commit()).status).toBe(403);
  expect(prisma.planMaterial.findFirst).not.toHaveBeenCalled();
});

it("lets an active expert member manage an organisation plan's materials", async () => {
  mockPlanOrgId = "org-1";
  mockActiveExpert = true;
  mockRows = [material()];
  expect((await commit()).status).toBe(200);
  expect(requireOrgAccess).not.toHaveBeenCalled();
});
