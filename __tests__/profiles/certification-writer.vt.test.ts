/**
 * @vitest-environment node
 */

/**
 * Saving the certification list keeps every certification it still names by
 * id, so its row and file survive an edit; a certification left out is
 * deleted, and its file is deleted after the transaction commits. Storage is
 * mocked; no request leaves the process.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/verification/notify-admins", () => ({
  attemptBellsAfterResponse: vi.fn(),
}));
vi.mock("../../lib/verification/submit-request", () => ({
  submitVerificationRequest: vi.fn(),
}));
vi.mock("../../lib/profiles/profile-completion", () => ({
  recomputeProfileCompletion: vi.fn(async () => {
    mockCalls.push("completion");
  }),
}));
vi.mock("../../lib/compliance/dpdp", () => ({
  ensureConsentPurposes: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: vi.fn(),
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));

const mockCalls: string[] = vi.hoisted(() => []);
const mockRemoveObjects = vi.hoisted(() =>
  vi.fn(async (bucket: string, paths: string[]) => {
    mockCalls.push(`remove:${bucket}/${paths.join(",")}`);
    return true;
  }),
);
vi.mock("../../lib/supabase-storage-core", () => ({
  removeObjects: (bucket: string, paths: string[]) =>
    mockRemoveObjects(bucket, paths),
  deleteAsset: vi.fn(async () => true),
  ensureBucketExists: vi.fn(async () => true),
  generateStorageFileName: vi.fn(),
  supabaseAdmin: null,
}));

const mockTx = vi.hoisted(() => ({
  workExperience: { deleteMany: vi.fn(), createMany: vi.fn() },
  education: { deleteMany: vi.fn(), createMany: vi.fn() },
  achievement: { deleteMany: vi.fn(), createMany: vi.fn() },
  certification: {
    findMany: vi.fn(async () => [
      { id: "c-kept", fileStoragePath: "certifications/u1/kept.pdf" },
      { id: "c-dropped", fileStoragePath: "certifications/u1/dropped.pdf" },
      { id: "c-plain", fileStoragePath: null },
    ]),
    deleteMany: vi.fn(async () => {
      mockCalls.push("deleteMany");
      return { count: 2 };
    }),
    updateMany: vi.fn(async () => {
      mockCalls.push("updateMany");
      return { count: 1 };
    }),
    createMany: vi.fn(async () => {
      mockCalls.push("createMany");
      return { count: 1 };
    }),
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(async (fn: (t: typeof mockTx) => unknown) => {
      const result = await fn(mockTx);
      mockCalls.push("commit");
      return result;
    }),
  },
}));

import { persistProfessionalBackground } from "../../utils/onboarding-server";
import { writeConsultantExperience } from "../../lib/data/consultant-experience";

const cert = (id: string | undefined, name: string) => ({
  ...(id ? { id } : {}),
  name,
  issuingOrganization: "AWS",
  issueDate: "2024-01-01",
});

beforeEach(() => {
  vi.clearAllMocks();
  mockCalls.length = 0;
});

describe("persistProfessionalBackground: certifications", () => {
  it("updates a named row in place, creates new ones and deletes the rest", async () => {
    const result = await persistProfessionalBackground(
      "u1",
      undefined,
      {
        certificationsList: [
          cert("c-kept", "Solutions Architect"),
          cert(undefined, "New one"),
          cert("cert_1700000000000", "Client id from the editor"),
          cert("c-of-someone-else", "Not this user's"),
        ],
      },
      mockTx as never,
    );

    expect(result).toEqual({
      removedCertificateFiles: ["certifications/u1/dropped.pdf"],
    });
    expect(mockTx.certification.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1", id: { in: ["c-dropped", "c-plain"] } },
    });
    // The owner predicate is in the same statement, and no file column is written.
    expect(mockTx.certification.updateMany).toHaveBeenCalledTimes(1);
    const update = mockTx.certification.updateMany.mock.calls[0] as unknown as [
      { where: unknown; data: Record<string, unknown> },
    ];
    expect(update[0].where).toEqual({ id: "c-kept", userId: "u1" });
    expect(Object.keys(update[0].data).some((k) => k.startsWith("file"))).toBe(
      false,
    );
    const created = mockTx.certification.createMany.mock
      .calls[0] as unknown as [
      { data: Array<{ name: string; userId: string }> },
    ];
    expect(created[0].data.map((d) => [d.userId, d.name])).toEqual([
      ["u1", "New one"],
      ["u1", "Client id from the editor"],
      ["u1", "Not this user's"],
    ]);
  });

  it("an id listed twice keeps the row once and creates the copy", async () => {
    await persistProfessionalBackground(
      "u1",
      undefined,
      {
        certificationsList: [cert("c-kept", "A"), cert("c-kept", "A again")],
      },
      mockTx as never,
    );
    expect(mockTx.certification.updateMany).toHaveBeenCalledTimes(1);
    const created = mockTx.certification.createMany.mock
      .calls[0] as unknown as [{ data: Array<{ name: string }> }];
    expect(created[0].data.map((d) => d.name)).toEqual(["A again"]);
  });

  it("an absent list leaves certifications alone", async () => {
    await expect(
      persistProfessionalBackground("u1", undefined, {}, mockTx as never),
    ).resolves.toEqual({ removedCertificateFiles: [] });
    expect(mockTx.certification.findMany).not.toHaveBeenCalled();
  });
});

describe("writeConsultantExperience", () => {
  it("deletes a removed certification's file only after the transaction commits", async () => {
    await writeConsultantExperience("u1", "cp1", {
      workExperiences: [],
      educationHistory: [],
      certificationsList: [
        {
          id: "c-kept",
          name: "A",
          issuingOrganization: "AWS",
          issueDate: new Date("2024-01-01"),
        },
      ],
      achievements: [],
    });
    expect(mockCalls.slice(-2)).toEqual([
      "commit",
      "remove:documents/certifications/u1/dropped.pdf",
    ]);
  });

  it("a kept certification another save deleted fails the save: nothing commits and no file is deleted", async () => {
    mockTx.certification.updateMany.mockImplementationOnce(async () => {
      mockCalls.push("updateMany");
      return { count: 0 };
    });
    await expect(
      writeConsultantExperience("u1", "cp1", {
        workExperiences: [],
        educationHistory: [],
        certificationsList: [
          {
            id: "c-kept",
            name: "A",
            issuingOrganization: "AWS",
            issueDate: new Date("2024-01-01"),
          },
        ],
        achievements: [],
      }),
    ).rejects.toThrow();
    expect(mockCalls).not.toContain("commit");
    expect(mockRemoveObjects).not.toHaveBeenCalled();
  });
});
