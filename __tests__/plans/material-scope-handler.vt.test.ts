/** @vitest-environment node */
/**
 * Session scopes on the plan-material routes: refused on plans without
 * sessions, checked against the plan under its row lock, capped per scope,
 * and moved by an edit rather than a re-upload.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleGetMaterials,
  handleMaterialUploadUrl,
  handleReorderMaterials,
  handleUpdateMaterial,
  handleUploadMaterial,
  type PlanMaterialsConfig,
} from "../../app/api/plans/shared/materials-handler";
import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import { verifyDirectUploadedObject } from "../../lib/documents/storage-verify";
import { deletePlanMaterial } from "../../lib/supabase";

const mockCalls: { name: string; args: unknown }[] = vi.hoisted(() => []);
const calls = () => mockCalls.map((c) => c.name);
const argsOf = (name: string) =>
  mockCalls.filter((c) => c.name === name).map((c) => c.args);
let mockScopeCount: number;
let mockBatchCount: number;
let mockTotalSessions: number;
let mockMaterialRow: Record<string, unknown> | null;

vi.mock("../../lib/prisma", () => {
  const record = (name: string, value: () => unknown) =>
    vi.fn(async (args?: unknown) => {
      mockCalls.push({ name, args });
      return value();
    });
  const tx = {
    $executeRaw: record("lock", () => 1),
    // The committer's share lock finds a live, unerased user.
    $queryRaw: vi.fn(async () => [{ id: "expert" }]),
    planMaterial: {
      findFirst: vi.fn(async (args: { where: Record<string, unknown> }) => {
        mockCalls.push({ name: "tx.findFirst", args });
        // The replay lookup (by storage path) finds nothing; the move reads the current scope.
        return "storagePath" in args.where ? null : mockMaterialRow;
      }),
      findMany: record("tx.findMany", () => [{ id: "m-1" }, { id: "m-2" }]),
      count: record("tx.count", () => mockScopeCount),
      aggregate: record("tx.aggregate", () => ({ _max: { order: 4 } })),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        mockCalls.push({ name: "tx.create", args });
        return { id: "new", ...args.data };
      }),
      updateMany: record("tx.updateMany", () => ({ count: 1 })),
      findUniqueOrThrow: record("tx.findUniqueOrThrow", () => ({ id: "m-1" })),
    },
    classPlan: {
      findUnique: record("tx.classPlan", () => ({
        totalSessions: mockTotalSessions,
      })),
    },
    class: { count: record("tx.class.count", () => mockBatchCount) },
    webinar: { count: record("tx.webinar.count", () => mockBatchCount) },
  };
  const ownedPlan = {
    findFirst: vi.fn(async function ({ where }: { where: { id: string } }) {
      return {
        id: where.id,
        expertProfile: { id: "expert-profile", userId: "expert" },
        organizationId: null,
      };
    }),
  };
  return {
    __esModule: true,
    default: {
      consultationPlan: ownedPlan,
      mentorshipPlan: ownedPlan,
      webinarPlan: {
        ...ownedPlan,
        findUnique: vi.fn(async function () {
          return { webinars: [] };
        }),
      },
      classPlan: {
        ...ownedPlan,
        findUnique: vi.fn(async function () {
          return {
            totalSessions: mockTotalSessions,
            classContents: [{ order: 2, title: "Pricing basics" }],
            classes: [
              {
                id: "batch-a",
                status: "SCHEDULED",
                schedulingPeriodStartsAt: new Date("2026-10-03T04:00:00Z"),
              },
            ],
          };
        }),
      },
      class: { count: vi.fn(async () => mockBatchCount) },
      webinar: { count: vi.fn(async () => mockBatchCount) },
      planMaterial: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async function () {
          return {
            storagePath: "plans/class-plans/plan-1/old.pdf",
            originalName: "Handout.pdf",
            sessionOrdinal: null,
            classId: null,
            webinarId: null,
            consultationPlan: null,
            mentorshipPlan: null,
            webinarPlan: null,
            classPlan: {
              id: "plan-1",
              expertProfile: { id: "expert-profile", userId: "expert" },
              organizationId: null,
            },
          };
        }),
        count: vi.fn(async () => 0),
      },
      user: {
        findUnique: vi.fn(async function () {
          return { erasedAt: null };
        }),
      },
      $transaction: vi.fn(async (run: (client: typeof tx) => unknown) =>
        run(tx),
      ),
    },
  };
});
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "expert" } };
  }),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(),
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
const MOCK_GRANT = vi.hoisted(() => "11111111-2222-4333-8444-555555555555.pdf");
const mockDeleteAsset = vi.hoisted(() =>
  vi.fn(async (_bucket: string, _path: string) => true),
);
const mockCopy = vi.hoisted(() =>
  vi.fn(async function (
    _from: string,
    to: string,
    _opts: { destinationBucket: string },
  ) {
    return {
      data: { path: to },
      error: null,
    };
  }),
);
vi.mock("../../lib/supabase-storage-core", () => ({
  generateStorageFileName: vi.fn(() => MOCK_GRANT),
  ensureBucketExists: vi.fn(async () => true),
  deleteAsset: (bucket: string, path: string) => mockDeleteAsset(bucket, path),
  supabaseAdmin: {
    storage: {
      from: () => ({
        createSignedUploadUrl: async () => ({
          data: { signedUrl: "https://storage.test/upload", token: "tok" },
          error: null,
        }),
        copy: (from: string, to: string, opts: { destinationBucket: string }) =>
          mockCopy(from, to, opts),
      }),
    },
  },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const CLASS: PlanMaterialsConfig = {
  planType: "class",
  planIdField: "classPlanId",
  planModel: "classPlan",
};
const WEBINAR: PlanMaterialsConfig = {
  planType: "webinar",
  planIdField: "webinarPlanId",
  planModel: "webinarPlan",
};
const CONSULTATION: PlanMaterialsConfig = {
  planType: "consultation",
  planIdField: "consultationPlanId",
  planModel: "consultationPlan",
};
const MENTORSHIP: PlanMaterialsConfig = {
  planType: "subscription",
  planIdField: "subscriptionPlanId",
  planModel: "mentorshipPlan",
};

const file = (config: PlanMaterialsConfig) => ({
  storagePath: `plans/${config.planType}-plans/plan-1/${MOCK_GRANT}`,
  originalName: "Handout.pdf",
  mimeType: "application/pdf",
  fileSize: 100,
});
const request = (body: unknown, method = "POST") =>
  new Request("http://localhost/api/plans/materials", {
    method,
    body: JSON.stringify(body),
  });
const codeOf = async (response: Response) =>
  ((await response.json()) as { code?: string }).code;

beforeEach(() => {
  vi.clearAllMocks();
  mockCalls.length = 0;
  mockScopeCount = 0;
  mockBatchCount = 1;
  mockTotalSessions = 4;
  mockMaterialRow = { sessionOrdinal: null, classId: null, webinarId: null };
  vi.mocked(verifyDirectUploadedObject, { deep: true }).mockResolvedValue({
    ok: true,
    fileName: "upload.pdf",
    fileSize: 100,
    mimeType: "application/pdf",
  });
});

describe("a scope on a plan without sessions", () => {
  it.each([CONSULTATION, MENTORSHIP])(
    "is refused on a $planType commit before storage or a transaction",
    async (config) => {
      const res = await handleUploadMaterial(
        request({ ...file(config), scope: { sessionOrdinal: 1 } }),
        "plan-1",
        config,
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe("MATERIAL_SCOPE_UNSUPPORTED");
      expect(verifyDirectUploadedObject).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(deletePlanMaterial).not.toHaveBeenCalled();
    },
  );

  it.each([CONSULTATION, MENTORSHIP])(
    "is refused on a $planType upload slot, list and reorder",
    async (config) => {
      const { storagePath: _unused, ...slot } = file(config);
      const presign = await handleMaterialUploadUrl(
        request({ ...slot, scope: { sessionOrdinal: 1 } }),
        "plan-1",
        config,
      );
      expect(await codeOf(presign)).toBe("MATERIAL_SCOPE_UNSUPPORTED");
      const list = await handleGetMaterials(
        new Request("http://localhost/x?sessionOrdinal=1"),
        "plan-1",
        config,
      );
      expect(list.status).toBe(400);
      expect(await codeOf(list)).toBe("MATERIAL_SCOPE_UNSUPPORTED");
      const order = await handleReorderMaterials(
        request({ orderedIds: ["m-1"], scope: { sessionOrdinal: 1 } }, "PUT"),
        "plan-1",
        config,
      );
      expect(await codeOf(order)).toBe("MATERIAL_SCOPE_UNSUPPORTED");
    },
  );
});

describe("a class commit with a scope", () => {
  const commit = (scope: unknown) =>
    handleUploadMaterial(request({ ...file(CLASS), scope }), "plan-1", CLASS);

  it("refuses a batch that is not one of this plan's, checked on the transaction after the lock", async () => {
    mockBatchCount = 0;
    const res = await commit({
      sessionOrdinal: 2,
      classId: "other-plans-batch",
    });
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe("MATERIAL_SCOPE_INVALID");
    expect(calls().indexOf("lock")).toBeLessThan(
      calls().indexOf("tx.class.count"),
    );
    expect(argsOf("tx.class.count")).toEqual([
      {
        where: {
          id: "other-plans-batch",
          classPlanId: "plan-1",
          deletedAt: null,
        },
      },
    ]);
    expect(calls()).not.toContain("tx.create");
    // Only this commit's fresh copy goes: a corrected retry may commit the same staged upload.
    const [[, claim], [, published]] = mockCopy.mock.calls;
    expect(mockDeleteAsset.mock.calls).toEqual([
      ["upload-staging", claim],
      ["documents", published],
    ]);
    expect(deletePlanMaterial).not.toHaveBeenCalled();
  });

  it.each([
    ["ordinal 0", { sessionOrdinal: 0 }, 400, "INVALID_INPUT"],
    [
      "an ordinal past the session count",
      { sessionOrdinal: 5 },
      400,
      "MATERIAL_SCOPE_INVALID",
    ],
    [
      "a webinar id on a class plan",
      { sessionOrdinal: 1, webinarId: "w" },
      400,
      "MATERIAL_SCOPE_INVALID",
    ],
    [
      "a class and a webinar together",
      { sessionOrdinal: 1, classId: "c", webinarId: "w" },
      400,
      "INVALID_INPUT",
    ],
  ])("refuses %s", async (_label, scope, status, code) => {
    const res = await commit(scope);
    expect(res.status).toBe(status);
    expect(await codeOf(res)).toBe(code);
    expect(calls()).not.toContain("tx.create");
  });

  it("refuses the eleventh file of one session scope and counts only that scope", async () => {
    mockScopeCount = 10;
    const res = await commit({ sessionOrdinal: 2, classId: "batch-a" });
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe("SESSION_MATERIAL_LIMIT_REACHED");
    expect(argsOf("tx.count")).toEqual([
      {
        where: {
          classPlanId: "plan-1",
          sessionOrdinal: 2,
          classId: "batch-a",
          webinarId: null,
        },
      },
    ]);
  });

  it("writes the scope columns and orders the file last within its scope", async () => {
    mockScopeCount = 9;
    const res = await commit({ sessionOrdinal: 2, classId: "batch-a" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      data: {
        sessionOrdinal: 2,
        classId: "batch-a",
        webinarId: null,
        order: 5,
      },
    });
  });

  it("answers a batch the foreign key refuses with the typed scope refusal, not a 500", async () => {
    vi.mocked(prisma.$transaction, { deep: true }).mockImplementationOnce(
      async () => {
        throw new Prisma.PrismaClientKnownRequestError("fk", {
          code: "P2003",
          clientVersion: "test",
        });
      },
    );
    const res = await commit({ sessionOrdinal: 2, classId: "batch-a" });
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe("MATERIAL_SCOPE_INVALID");
    expect(deletePlanMaterial).not.toHaveBeenCalled();
  });

  it("keeps the whole-offering cap at 25", async () => {
    mockScopeCount = 24;
    expect((await commit(undefined)).status).toBe(201);
    mockScopeCount = 25;
    const res = await commit(undefined);
    expect(await codeOf(res)).toBe("MATERIAL_LIMIT_REACHED");
  });
});

describe("a webinar scope", () => {
  it("has one session per run", async () => {
    const commit = (scope: unknown) =>
      handleUploadMaterial(
        request({ ...file(WEBINAR), scope }),
        "plan-1",
        WEBINAR,
      );
    expect(
      (await commit({ sessionOrdinal: 1, webinarId: "run-1" })).status,
    ).toBe(201);
    const res = await commit({ sessionOrdinal: 2 });
    expect(await codeOf(res)).toBe("MATERIAL_SCOPE_INVALID");
  });
});

describe("moving a file between scopes", () => {
  const patch = (body: unknown) =>
    handleUpdateMaterial(request(body, "PATCH"), "m-1");

  it("is an edit under the plan lock, ordered last in the new scope", async () => {
    mockScopeCount = 3;
    const res = await patch({
      scope: { sessionOrdinal: 2, classId: "batch-a" },
    });
    expect(res.status).toBe(200);
    expect(calls().indexOf("lock")).toBeLessThan(
      calls().indexOf("tx.updateMany"),
    );
    expect(argsOf("tx.updateMany")).toEqual([
      {
        where: { id: "m-1", classPlanId: "plan-1" },
        data: {
          sessionOrdinal: 2,
          classId: "batch-a",
          webinarId: null,
          order: 5,
        },
      },
    ]);
    expect(verifyDirectUploadedObject).not.toHaveBeenCalled();
  });

  it("refuses a move into a full scope", async () => {
    mockScopeCount = 10;
    const res = await patch({ scope: { sessionOrdinal: 2 } });
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe("SESSION_MATERIAL_LIMIT_REACHED");
    expect(calls()).not.toContain("tx.updateMany");
  });

  it("refuses a move to an unknown batch", async () => {
    mockBatchCount = 0;
    const res = await patch({
      scope: { sessionOrdinal: 2, classId: "elsewhere" },
    });
    expect(await codeOf(res)).toBe("MATERIAL_SCOPE_INVALID");
    expect(calls()).not.toContain("tx.updateMany");
  });

  it("answers a batch the foreign key refuses with the typed scope refusal, not a 500", async () => {
    vi.mocked(prisma.$transaction, { deep: true }).mockImplementationOnce(
      async () => {
        throw new Prisma.PrismaClientKnownRequestError("fk", {
          code: "P2003",
          clientVersion: "test",
        });
      },
    );
    const res = await patch({
      scope: { sessionOrdinal: 2, classId: "batch-a" },
    });
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe("MATERIAL_SCOPE_INVALID");
  });

  it("does nothing to the scope when it is unchanged", async () => {
    mockMaterialRow = { sessionOrdinal: 2, classId: null, webinarId: null };
    const res = await patch({ scope: { sessionOrdinal: 2 } });
    expect(res.status).toBe(200);
    expect(calls()).not.toContain("tx.count");
  });
});

describe("listing with a batch of the wrong plan kind", () => {
  it.each([
    { config: CLASS, search: "?sessionOrdinal=1&webinarId=run-1" },
    { config: WEBINAR, search: "?sessionOrdinal=1&classId=batch-a" },
  ])(
    "answers 400 on a $config.planType plan for $search",
    async ({ config, search }) => {
      const res = await handleGetMaterials(
        new Request(`http://localhost/x${search}`),
        "plan-1",
        config,
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe("MATERIAL_SCOPE_INVALID");
      expect(prisma.planMaterial.findMany).not.toHaveBeenCalled();
    },
  );

  it("still lists a batch this plan no longer schedules", async () => {
    mockBatchCount = 0;
    const res = await handleGetMaterials(
      new Request("http://localhost/x?sessionOrdinal=1&webinarId=old-run"),
      "plan-1",
      WEBINAR,
    );
    expect(res.status).toBe(200);
    expect(prisma.planMaterial.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          webinarPlanId: "plan-1",
          sessionOrdinal: 1,
          classId: null,
          webinarId: "old-run",
        },
      }),
    );
  });
});

describe("listing a class plan's materials", () => {
  it("returns the sessions and batches the editor names scopes with", async () => {
    const res = await handleGetMaterials(
      new Request("http://localhost/x"),
      "plan-1",
      CLASS,
    );
    const body = (await res.json()) as { scopeOptions: unknown };
    expect(body.scopeOptions).toEqual({
      kind: "class",
      sessionCount: 4,
      sessions: [
        { ordinal: 1, label: "Session 1" },
        { ordinal: 2, label: "Session 2 · Pricing basics" },
        { ordinal: 3, label: "Session 3" },
        { ordinal: 4, label: "Session 4" },
      ],
      batches: [
        { id: "batch-a", label: "Batch that started 3 Oct", cancelled: false },
      ],
    });
  });

  it("narrows to one scope from the query", async () => {
    await handleGetMaterials(
      new Request("http://localhost/x?sessionOrdinal=2&classId=batch-a"),
      "plan-1",
      CLASS,
    );
    expect(prisma.planMaterial.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          classPlanId: "plan-1",
          sessionOrdinal: 2,
          classId: "batch-a",
          webinarId: null,
        },
      }),
    );
  });
});
