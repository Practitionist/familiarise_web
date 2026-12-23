/**
 * @vitest-environment node
 */

/**
 * processOnboardingData: the CAS claim is the first write, a lost claim never
 * rewrites profile rows, and recovery reports success only when the account
 * already holds the submitted path's profile.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/verification/notify-admins", () => ({
  attemptBellsAfterResponse: vi.fn(),
}));
vi.mock("../../lib/verification/submit-request", () => ({
  submitVerificationRequest: vi.fn(),
}));
vi.mock("../../lib/profiles/profile-completion", () => ({
  recomputeProfileCompletion: vi.fn(),
}));
vi.mock("../../lib/compliance/dpdp", () => ({
  ensureConsentPurposes: vi.fn(),
}));

const tx = {
  user: {
    updateMany: vi.fn(),
    update: vi.fn(),
    // The back-office refusal reads the role before the profile write.
    findUnique: vi.fn(async function () {
      return { role: "USER" };
    }),
    findUniqueOrThrow: vi.fn(),
  },
  newsletterMailingListMember: { upsert: vi.fn() },
  learnerProfile: { upsert: vi.fn() },
};
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(),
    user: { findUnique: vi.fn() },
  },
}));

import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import { ensureConsentPurposes } from "../../lib/compliance/dpdp";
import { processOnboardingData } from "../../utils/onboarding-server";

const USER_ID = "user-1";
const PROVENANCE = { ip: "203.0.113.9", userAgent: "Jest" };
const mockTransaction = prisma.$transaction as unknown as Mock;
const mockFindUnique = prisma.user.findUnique as unknown as Mock;
const mockEnsureConsent = ensureConsentPurposes as unknown as Mock;

const consulteeBody = (overrides: Record<string, unknown> = {}) => ({
  path: "LEARNER",
  name: "Ada Lovelace",
  email: "ada@example.com",
  dateOfBirth: "1990-06-15",
  learnerProfile: { create: {} },
  termsAccepted: true,
  privacyAccepted: true,
  ...overrides,
});

function storedUser(overrides: Record<string, unknown> = {}) {
  return {
    id: USER_ID,
    role: "USER",
    onboardingCompleted: true,
    expertProfile: null,
    learnerProfile: { id: "cee_1" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTransaction.mockImplementation(async (fn: (t: typeof tx) => unknown) =>
    fn(tx),
  );
  mockFindUnique.mockImplementation(async (args: { select?: unknown }) =>
    args.select ? { id: USER_ID } : storedUser(),
  );
  tx.user.updateMany.mockResolvedValue({ count: 1 });
  tx.learnerProfile.upsert.mockResolvedValue({ id: "cee_1" });
  tx.user.findUniqueOrThrow.mockImplementation(
    async (args: { include?: unknown }) =>
      args.include ? storedUser() : { email: "user@example.com" },
  );
});

describe("processOnboardingData claim-first CAS", () => {
  it("claims before any profile write and stamps consent server-side", async () => {
    const order: string[] = [];
    tx.user.updateMany.mockImplementation(async () => {
      order.push("claim");
      return { count: 1 };
    });
    tx.learnerProfile.upsert.mockImplementation(async () => {
      order.push("profile");
      return { id: "cee_1" };
    });

    const result = await processOnboardingData(
      USER_ID,
      consulteeBody({ marketingConsent: true }),
      PROVENANCE,
    );

    expect(result.success).toBe(true);
    expect(order).toEqual(["claim", "profile"]);
    const claim = tx.user.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({
      id: USER_ID,
      onboardingCompleted: { not: true },
      erasedAt: null,
    });
    expect(claim.data.onboardingCompleted).toBe(true);
    // Onboarding writes a profile, never a role.
    expect(claim.data).not.toHaveProperty("role");
    expect(claim.data.termsAcceptedAt).toBeInstanceOf(Date);
    expect(claim.data.privacyAcceptedAt).toBeInstanceOf(Date);
    expect(claim.data.adultConfirmedAt).toBeInstanceOf(Date);
    expect(mockEnsureConsent).toHaveBeenCalledWith(
      tx,
      USER_ID,
      expect.arrayContaining(["PRIMARY_PROCESSING", "MARKETING_COMMS"]),
    );
  });

  it("refuses a payload without consent before opening a transaction", async () => {
    const result = await processOnboardingData(
      USER_ID,
      consulteeBody({ termsAccepted: undefined }),
      PROVENANCE,
    );
    expect(result).toMatchObject({
      success: false,
      code: "VALIDATION",
      field: "termsAccepted",
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("refuses an under-18 date of birth before opening a transaction", async () => {
    const minor = new Date();
    minor.setUTCFullYear(minor.getUTCFullYear() - 16);
    const result = await processOnboardingData(
      USER_ID,
      consulteeBody({ dateOfBirth: minor.toISOString().slice(0, 10) }),
      PROVENANCE,
    );
    expect(result).toMatchObject({
      success: false,
      code: "VALIDATION",
      field: "dateOfBirth",
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("double submit: the second claim loses, writes no profile, and recovers as success", async () => {
    tx.user.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const [first, second] = await Promise.all([
      processOnboardingData(USER_ID, consulteeBody(), PROVENANCE),
      processOnboardingData(USER_ID, consulteeBody(), PROVENANCE),
    ]);

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(tx.learnerProfile.upsert).toHaveBeenCalledTimes(1);
  });

  it("a lost claim for a different path is ALREADY_ONBOARDED, not silent success", async () => {
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    mockFindUnique.mockImplementation(async (args: { select?: unknown }) =>
      args.select
        ? { id: USER_ID }
        : storedUser({ expertProfile: { id: "cp_1" }, learnerProfile: null }),
    );

    const result = await processOnboardingData(
      USER_ID,
      consulteeBody(),
      PROVENANCE,
    );

    expect(result).toMatchObject({ success: false, code: "ALREADY_ONBOARDED" });
    expect(tx.learnerProfile.upsert).not.toHaveBeenCalled();
  });

  it("a lost claim whose path profile is missing is not reported as success", async () => {
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    mockFindUnique.mockImplementation(async (args: { select?: unknown }) =>
      args.select ? { id: USER_ID } : storedUser({ learnerProfile: null }),
    );
    const result = await processOnboardingData(
      USER_ID,
      consulteeBody({ path: "LEARNER" }),
      PROVENANCE,
    );
    expect(result).toMatchObject({ success: false, code: "ALREADY_ONBOARDED" });
  });

  it("recovers a concurrent P2002 once the other request completed onboarding", async () => {
    tx.learnerProfile.upsert.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["userId"] },
      }),
    );
    const result = await processOnboardingData(
      USER_ID,
      consulteeBody(),
      PROVENANCE,
    );
    expect(result.success).toBe(true);
  });

  it("maps a P2002 on User.phone to a refusal routed to the phone field", async () => {
    tx.user.updateMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["phone"] },
      }),
    );
    const result = await processOnboardingData(
      USER_ID,
      consulteeBody({ phone: "+919876543210" }),
      PROVENANCE,
    );
    expect(result).toMatchObject({
      success: false,
      code: "PHONE_TAKEN",
      field: "phone",
    });
  });

  it("refuses an invalid professional-background entry instead of dropping it", async () => {
    const result = await processOnboardingData(
      USER_ID,
      consulteeBody({ workExperiences: [{ company: "" }] }),
      PROVENANCE,
    );
    expect(result).toMatchObject({
      success: false,
      field: "workExperiences",
    });
  });
});

// The result goes straight to the browser; only the ids the wizard routes on may leave.
describe("processOnboardingData result handed to the browser", () => {
  it("carries only the user id and the two profile ids", async () => {
    tx.user.findUniqueOrThrow.mockImplementation(
      async (args: { include?: unknown }) =>
        args.include
          ? storedUser({
              email: "ada@example.com",
              phone: "+910000000000",
              expertProfile: { id: "cp_1" },
            })
          : { email: "ada@example.com" },
    );
    const result = await processOnboardingData(
      USER_ID,
      consulteeBody(),
      PROVENANCE,
    );
    expect(result.success).toBe(true);
    expect(result.user).toEqual({
      id: USER_ID,
      expertProfileId: "cp_1",
      learnerProfileId: "cee_1",
    });
  });

  it("reads the consultant profile through an id-only select", async () => {
    await processOnboardingData(USER_ID, consulteeBody(), PROVENANCE);
    const read = tx.user.findUniqueOrThrow.mock.calls.find(
      ([args]: { include?: { expertProfile?: unknown } }[]) => args.include,
    );
    expect(read?.[0].include.expertProfile).toEqual({ select: { id: true } });
  });
});
