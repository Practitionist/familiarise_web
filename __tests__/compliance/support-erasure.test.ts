/** @vitest-environment node */

import { describe, expect, it, vi } from "vitest";
import { unverifiedUserPurgeWhere } from "../../lib/auth/unfinished-account-rules";
import {
  ERASED_SUPPORT_TEXT,
  scrubSupportPiiTx,
  supportRetainedHistoryCount,
} from "../../lib/support/erasure";

const count = (n: number) => ({ count: vi.fn(async () => n) });

describe("support history routes an erasure to the scrub path", () => {
  it("counts cases with decisions, evidence or files plus support rows the user authored", async () => {
    const db = {
      supportCase: count(1),
      supportCaseEvidenceRequest: count(2),
      supportCaseAttachment: count(0),
      supportCaseDecision: count(0),
      supportFinancialRecommendation: count(0),
      supportCaseChatAccess: count(4),
      moderationAction: count(3),
    };
    await expect(supportRetainedHistoryCount(db as never, "u1")).resolves.toBe(
      10,
    );
    expect(db.moderationAction.count).toHaveBeenCalledWith({
      where: {
        report: { OR: [{ reportedById: "u1" }, { targetUserId: "u1" }] },
      },
    });
    expect(db.supportCaseChatAccess.count).toHaveBeenCalledWith({
      where: { grantedById: "u1" },
    });
    expect(db.supportCase.count).toHaveBeenCalledWith({
      where: {
        OR: [{ requesterUserId: "u1" }, { submitterUserId: "u1" }],
        AND: {
          OR: expect.arrayContaining([
            { decisions: { some: {} } },
            { evidenceRequests: { some: {} } },
            { attachments: { some: {} } },
            { chatAccess: { some: {} } },
            { events: { some: {} } },
          ]),
        },
      },
    });
  });

  it("is zero for a user whose cases a cascade can remove", async () => {
    const db = {
      supportCase: count(0),
      supportCaseEvidenceRequest: count(0),
      supportCaseAttachment: count(0),
      supportCaseDecision: count(0),
      supportFinancialRecommendation: count(0),
      supportCaseChatAccess: count(0),
      moderationAction: count(0),
    };
    await expect(supportRetainedHistoryCount(db as never, "u1")).resolves.toBe(
      0,
    );
  });
});

describe("scrubSupportPiiTx", () => {
  const tx = {
    moderationReport: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    moderationAction: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    supportCase: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    supportCaseMessage: {
      updateMany: vi.fn(async function () {
        return { count: 2 };
      }),
    },
    supportCaseEvidenceRequest: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    supportCaseAttachment: {
      updateMany: vi.fn(async function () {
        return { count: 2 };
      }),
    },
  };

  it("redacts case text, contact details, the user's messages and evidence responses", async () => {
    await scrubSupportPiiTx(tx as never, "u1");

    expect(tx.supportCase.updateMany).toHaveBeenCalledWith({
      where: { OR: [{ requesterUserId: "u1" }, { submitterUserId: "u1" }] },
      data: expect.objectContaining({
        description: ERASED_SUPPORT_TEXT,
        callbackPhone: null,
        externalRequesterEmail: null,
        externalRequesterName: null,
      }),
    });
    expect(tx.supportCaseMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: expect.arrayContaining([{ authorUserId: "u1" }]),
        },
        data: expect.objectContaining({ body: ERASED_SUPPORT_TEXT }),
      }),
    );
    expect(tx.supportCaseEvidenceRequest.updateMany).toHaveBeenCalledWith({
      where: { recipientUserId: "u1", responseBody: { not: null } },
      data: { responseBody: ERASED_SUPPORT_TEXT },
    });
    expect(tx.supportCaseEvidenceRequest.updateMany).toHaveBeenCalledWith({
      where: { requestedById: "u1" },
      data: { prompt: ERASED_SUPPORT_TEXT },
    });
    expect(tx.supportCaseAttachment.updateMany).toHaveBeenCalledWith({
      where: { uploadedById: "u1" },
      data: { originalName: ERASED_SUPPORT_TEXT },
    });
    // Only an unconfirmed upload is tombstoned; the evidence purge deletes confirmed files past retention.
    expect(tx.supportCaseAttachment.updateMany).toHaveBeenCalledWith({
      where: { uploadedById: "u1", completedAt: null, deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(tx.supportCaseAttachment.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.moderationReport.updateMany).toHaveBeenCalledWith({
      where: {
        reportedById: "u1",
        status: { in: ["DISMISSED", "ACTION_TAKEN"] },
      },
      data: {
        reason: ERASED_SUPPORT_TEXT,
        description: null,
        contentText: null,
      },
    });
    expect(tx.moderationReport.updateMany).toHaveBeenCalledWith({
      where: { targetUserId: "u1" },
      data: { contentText: null },
    });
    expect(tx.moderationAction.updateMany).toHaveBeenCalledWith({
      where: {
        report: { OR: [{ reportedById: "u1" }, { targetUserId: "u1" }] },
        notes: { not: null },
      },
      data: { notes: null },
    });
  });
});

describe("unverified-account purge", () => {
  it("spares a user who is the requester on any support case", () => {
    expect(unverifiedUserPurgeWhere(new Date())).toMatchObject({
      supportCasesSubmitted: { none: {} },
      supportCasesRequested: { none: {} },
    });
  });
});
