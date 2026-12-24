/**
 * @vitest-environment node
 */

/**
 * Verification group: the back-office queue reader and the review page's
 * reader select an explicit consultantProfile projection, never a whole row.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { allKeys, readSource as read } from "../fixtures/consultant-projection";
import prisma from "@/lib/prisma";
import {
  getVerificationItem,
  getVerificationQueue,
} from "../../lib/api/operators/verification";
import {
  CONSULTANT_PII_FIELDS,
  consultantPublicScalars,
} from "../../lib/data/consultant-public";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfileVerification: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
  },
}));

const verificationDb = (
  prisma as unknown as {
    expertProfileVerification: {
      findUnique: Mock;
      findMany: Mock;
      count: Mock;
      groupBy: Mock;
    };
  }
).expertProfileVerification;
const QUEUE_ARGS = {
  where: { status: "PENDING" as const },
  paging: { page: 1, limit: 20, skip: 0 },
};

const user = {
  id: "u-1",
  name: "Ada",
  email: "ada@example.com",
  image: null,
  linkedinUrl: null,
  bio: null,
  workExperiences: [],
  certifications: [],
  educations: [],
};

describe("getVerificationQueue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    verificationDb.findMany.mockResolvedValue([
      {
        id: "v-1",
        status: "PENDING",
        submittedAt: new Date("2026-01-01T00:00:00.000Z"),
        notes: null,
        rejectionReason: null,
        feedbackDetails: null,
        reviewedAt: null,
        reviewedById: null,
        reviewNotes: null,
        documents: [],
        expertProfile: {
          id: "cp-1",
          userId: "u-1",
          description: "d",
          experience: 3,
          headline: "h",
          user,
          domain: { id: "d-1", name: "Data" },
          subDomains: [],
        },
      },
    ]);
    verificationDb.count.mockResolvedValue(1);
    verificationDb.groupBy.mockResolvedValue([]);
  });

  it("reads exactly the review page's columns from the profile", async () => {
    await getVerificationQueue(QUEUE_ARGS);
    const args = verificationDb.findMany.mock.calls[0][0];
    const profile = args.include.expertProfile;
    expect(profile).not.toHaveProperty("include");
    expect(Object.keys(profile.select).sort()).toEqual([
      "description",
      "domain",
      "experience",
      "headline",
      "id",
      "subDomains",
      "user",
      "userId",
    ]);
    expect(profile.select.domain).toEqual({ select: { id: true, name: true } });
    expect(
      CONSULTANT_PII_FIELDS.filter((f) => allKeys(profile).includes(f)),
    ).toEqual([]);
  });

  it("reads one application for its review page with the queue's own projection", async () => {
    await getVerificationQueue(QUEUE_ARGS);
    verificationDb.findUnique.mockResolvedValue(null);
    expect(await getVerificationItem("v-1")).toBeNull();
    const detail = verificationDb.findUnique.mock.calls[0][0];
    expect(detail.where).toEqual({ id: "v-1" });
    expect(detail.include).toBe(
      verificationDb.findMany.mock.calls[0][0].include,
    );
    expect(detail.include.documents.select).not.toHaveProperty("fileUrl");
    expect(detail.include.documents.select).not.toHaveProperty("storagePath");
  });

  it("flattens the row into the queue shape without profile columns", async () => {
    const result = await getVerificationQueue(QUEUE_ARGS);
    const [row] = result.verifications;
    expect(Object.keys(row.consultant).sort()).toEqual(
      [
        "bio",
        "certifications",
        "description",
        "domain",
        "education",
        "email",
        "experience",
        "headline",
        "image",
        "isVerified",
        "linkedinUrl",
        "name",
        "profileId",
        "subDomains",
        "userId",
        "verificationStatus",
        "workExperiences",
      ].sort(),
    );
  });
});

describe("verification sources use explicit projections", () => {
  const files = ["lib/api/operators/verification.ts"];

  it.each(files)("%s has no bare expertProfile fetch", (rel) => {
    const src = read(rel);
    expect(src).not.toMatch(/expertProfile:\s*true/);
    expect(src).not.toMatch(/expertProfile:\s*\{\s*include/);
    expect(src).not.toMatch(/expertProfile:\s*\{[^}]*user:\s*true/);
    expect(src).not.toMatch(/\buser:\s*true/);
    expect(src).toMatch(/expertProfile:\s*\{\s*select:/);
  });

  it("the queue reader names its profile columns explicitly", () => {
    const src = read("lib/api/operators/verification.ts");
    const start = src.indexOf("expertProfile: {");
    const block = src.slice(start, src.indexOf("user: {", start));
    for (const column of [
      "id: true",
      "userId: true",
      "description: true",
      "experience: true",
      "headline: true",
    ]) {
      expect(block).toContain(column);
    }
    expect(CONSULTANT_PII_FIELDS.filter((f) => block.includes(f))).toEqual([]);
  });

  it("consultantPublicScalars contains no statutory PII column", () => {
    const keys = allKeys(consultantPublicScalars);
    expect(CONSULTANT_PII_FIELDS.filter((f) => keys.includes(f))).toEqual([]);
  });
});
