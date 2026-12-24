/**
 * @vitest-environment node
 */
/**
 * The one review writer, on the audited door's transaction: reason codes on
 * flagged documents, a CAS on the open row, the NEEDS_INFO round cap, and the
 * profile flip. Every refusal is an OpsRefusal with its own status.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const tx = vi.hoisted(() => ({
  expertProfileVerification: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    updateMany: vi.fn(),
  },
  profileVerificationDocument: { updateMany: vi.fn() },
  expertProfile: { update: vi.fn(), findUnique: vi.fn() },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  },
}));
vi.mock("../../lib/profiles/profile-completion", () => ({
  __esModule: true,
  recomputeProfileCompletion: vi.fn(async () => 50),
}));
const mockNotify: Mock = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      success: true,
      staged: { id: "o1" },
    };
  }),
);
const mockStageEmail: Mock = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      emailType: "VERIFICATION_DECIDED",
      budgetMs: 5000,
      list: [],
    };
  }),
);
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyVerificationStatusChanged: (...args: unknown[]) => mockNotify(...args),
}));
vi.mock("../../lib/email", () => ({
  __esModule: true,
  stageVerificationDecidedEmail: (...args: unknown[]) =>
    mockStageEmail(...args),
}));

import {
  findFeedbackWithoutIssue,
  MAX_NEEDS_INFO_ROUNDS,
  reviewVerificationTx,
} from "../../lib/verification/review";
import type { Tx } from "../../lib/prisma";

/** The decision on the mocked tx, or the refusal's code; a refusal is an OpsRefusal. */
const reviewVerification = (
  input: Parameters<typeof reviewVerificationTx>[1],
) =>
  reviewVerificationTx(tx as unknown as Tx, input).then(
    (decided) => ({ ok: true as const, ...decided }),
    (err: { code: string; httpStatus: number; name: string }) => ({
      ok: false as const,
      code: err.code,
      httpStatus: err.httpStatus,
      name: err.name,
    }),
  );

const base = {
  verificationId: "v1",
  reviewerId: "staff1",
};

function primeOpenRequest(round = 0, documents = 1) {
  tx.expertProfileVerification.findUnique.mockResolvedValue({
    status: "PENDING",
    expertProfileId: "cp1",
    expertProfile: { userId: "u1" },
    _count: { documents },
  });
  tx.expertProfileVerification.findFirst.mockResolvedValue(null);
  tx.expertProfileVerification.count.mockResolvedValue(round);
  tx.expertProfileVerification.updateMany.mockResolvedValue({ count: 1 });
  tx.profileVerificationDocument.updateMany.mockResolvedValue({ count: 1 });
  tx.expertProfile.update.mockResolvedValue({});
}

beforeEach(() => {
  for (const model of Object.values(tx)) {
    for (const fn of Object.values(model)) (fn as Mock).mockReset();
  }
});

describe("findFeedbackWithoutIssue", () => {
  it("names the first flagged document with no reason code", () => {
    expect(
      findFeedbackWithoutIssue([
        { documentId: "a", isValid: true },
        { documentId: "b", isValid: false, issue: "EXPIRED" },
        { documentId: "c", isValid: false },
      ]),
    ).toBe("c");
    expect(findFeedbackWithoutIssue(undefined)).toBeNull();
  });
});

describe("reviewVerification", () => {
  it("approves: CAS from an open state, profile VERIFIED + isVerified, notices staged in the tx", async () => {
    primeOpenRequest();
    const outcome = await reviewVerification({ ...base, status: "APPROVED" });
    expect(outcome).toMatchObject({ ok: true, profileStatus: "VERIFIED" });
    expect(mockNotify).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ status: "VERIFIED" }),
      { tx },
    );
    expect(mockStageEmail).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", status: "VERIFIED" }),
      tx,
    );
    expect(tx.expertProfileVerification.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "v1", status: { in: ["PENDING", "NEEDS_INFO"] } },
      }),
    );
    expect(tx.expertProfile.update).toHaveBeenCalledWith({
      where: { id: "cp1" },
      data: { verificationStatus: "VERIFIED", isVerified: true },
    });
  });

  it("refuses to approve a request with no documents, but lets it be sent back", async () => {
    primeOpenRequest(0, 0);
    const approved = await reviewVerification({ ...base, status: "APPROVED" });
    expect(approved).toMatchObject({
      ok: false,
      code: "NO_DOCUMENTS",
      httpStatus: 409,
      name: "OpsRefusal",
    });
    expect(tx.expertProfileVerification.updateMany).not.toHaveBeenCalled();
    expect(tx.expertProfile.update).not.toHaveBeenCalled();

    primeOpenRequest(0, 0);
    const sentBack = await reviewVerification({
      ...base,
      status: "NEEDS_INFO",
    });
    expect(sentBack).toMatchObject({ ok: true });
  });

  it("refuses to decide an already-decided row", async () => {
    primeOpenRequest();
    tx.expertProfileVerification.findUnique.mockResolvedValue({
      status: "APPROVED",
      expertProfileId: "cp1",
      expertProfile: { userId: "u1" },
    });
    tx.expertProfileVerification.updateMany.mockResolvedValue({ count: 0 });
    const outcome = await reviewVerification({ ...base, status: "REJECTED" });
    expect(outcome).toMatchObject({
      ok: false,
      code: "ALREADY_DECIDED",
      httpStatus: 409,
      name: "OpsRefusal",
    });
    expect(tx.expertProfile.update).not.toHaveBeenCalled();
  });

  it("refuses a flagged document without a reason before touching the database", async () => {
    primeOpenRequest();
    const outcome = await reviewVerification({
      ...base,
      status: "NEEDS_INFO",
      rejectionReason: "Blurry",
      documentFeedback: [{ documentId: "d1", isValid: false }],
    });
    expect(outcome).toMatchObject({ ok: false, code: "ISSUE_REQUIRED" });
    expect(tx.expertProfileVerification.findUnique).not.toHaveBeenCalled();
  });

  it("caps NEEDS_INFO at the round limit but still allows a final decision", async () => {
    primeOpenRequest(MAX_NEEDS_INFO_ROUNDS);
    const capped = await reviewVerification({ ...base, status: "NEEDS_INFO" });
    expect(capped).toMatchObject({ ok: false, code: "ROUND_CAP" });

    primeOpenRequest(MAX_NEEDS_INFO_ROUNDS);
    const rejected = await reviewVerification({ ...base, status: "REJECTED" });
    expect(rejected).toMatchObject({ ok: true, profileStatus: "REJECTED" });
  });

  it("NEEDS_INFO names itself on the bell while the profile goes back to PENDING_VERIFICATION", async () => {
    primeOpenRequest();
    const outcome = await reviewVerification({ ...base, status: "NEEDS_INFO" });
    expect(outcome).toMatchObject({
      ok: true,
      profileStatus: "PENDING_VERIFICATION",
    });
    expect(mockNotify).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ status: "NEEDS_INFO" }),
      { tx },
    );
    expect(mockStageEmail).toHaveBeenCalledWith(
      expect.objectContaining({ status: "PENDING_VERIFICATION" }),
      tx,
    );
  });

  it("refuses an unknown request before any write", async () => {
    tx.expertProfileVerification.findUnique.mockResolvedValue(null);
    const outcome = await reviewVerification({ ...base, status: "APPROVED" });
    expect(outcome).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(tx.expertProfileVerification.updateMany).not.toHaveBeenCalled();
  });

  it("rolls back when a fed-back document is not on this request", async () => {
    primeOpenRequest();
    tx.profileVerificationDocument.updateMany.mockResolvedValue({ count: 0 });
    const outcome = await reviewVerification({
      ...base,
      status: "NEEDS_INFO",
      documentFeedback: [
        { documentId: "other", isValid: false, issue: "UNCLEAR_SCAN" },
      ],
    });
    expect(outcome).toMatchObject({
      ok: false,
      code: "DOCUMENT_NOT_ON_REQUEST",
    });
    // Scoped to the request, so a document id from another request cannot be relabelled.
    expect(tx.profileVerificationDocument.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "other", verificationId: "v1" },
      }),
    );
    expect(tx.expertProfile.update).not.toHaveBeenCalled();
  });

  it("only NEEDS_INFO from PENDING; a NEEDS_INFO row cannot be asked again", async () => {
    primeOpenRequest();
    await reviewVerification({ ...base, status: "NEEDS_INFO" });
    expect(tx.expertProfileVerification.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "v1", status: { in: ["PENDING"] } },
      }),
    );
  });
});
