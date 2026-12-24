/**
 * @vitest-environment node
 */

/**
 * AC-J8 and AC-J10 of the cutover baseline: an instant ends in At, a boolean
 * starts with is or has, the sidecars read the new column names, and Better
 * Auth's TwoFactor.lockedUntil keeps its name.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const SCHEMA = readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8");
const CHECKS = readFileSync(
  path.join(ROOT, "prisma/sql/check-constraints.sql"),
  "utf8",
);

function fields(model: string): string[] {
  const match = new RegExp(
    `^model ${model} \\{\\n([\\s\\S]*?)\\n\\}`,
    "m",
  ).exec(SCHEMA);
  if (!match) throw new Error(`model ${model} is not declared`);
  return match[1]
    .split("\n")
    .map((line) => /^\s{2}([a-zA-Z]\w*)\s/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

describe("instants end in At", () => {
  it.each([
    ["Dispute", "dueAt", "dueBy"],
    ["Webinar", "retimeDeadlineAt", "retimeBy"],
    ["Class", "retimeDeadlineAt", "retimeBy"],
    ["SupportCase", "awaitingUserSinceAt", "awaitingUserSince"],
    ["NotificationOutbox", "notBeforeAt", "notBefore"],
    ["IdempotencyRecord", "lockedUntilAt", "lockedUntil"],
    ["ExpertEarnings", "holdUntilAt", "holdUntil"],
    ["OrganizationEarnings", "holdUntilAt", "holdUntil"],
    ["PayoutAccount", "payoutsAllowedFromAt", "payoutsAllowedAfter"],
    [
      "OrganizationPayoutAccount",
      "payoutsAllowedFromAt",
      "payoutsAllowedAfter",
    ],
    ["ExpertPayout", "mustPayByAt", "mustPayByDate"],
    ["OrganizationPayout", "mustPayByAt", "mustPayByDate"],
  ])("%s.%s replaces %s", (model, now, was) => {
    expect(fields(model)).toContain(now);
    expect(fields(model)).not.toContain(was);
  });

  it("leaves Better Auth's TwoFactor.lockedUntil alone", () => {
    expect(fields("TwoFactor")).toContain("lockedUntil");
  });
});

describe("booleans start with is or has", () => {
  it.each([
    ["ReferralProgramConfig", "isPaused", "paused"],
    ["WebhookEvent", "isProcessed", "processed"],
    ["LedgerReconciliationReport", "isBalanced", "ok"],
    ["SupportFinancialRecommendation", "isApproved", "approved"],
    ["SupportFinancialRecommendation", "releasesSeat", "releaseSeat"],
    ["DigitalProductDownload", "isStreamed", "streamed"],
    ["ExpertProfile", "isAcceptingRequests", "acceptingRequests"],
    ["OrgMembership", "isExclusive", "exclusiveEngagement"],
    ["OrganizationInvoice", "isReverseCharge", "reverseCharge"],
    ["ExpertTaxInfo", "isPanVerified", "panVerified"],
    ["ExpertTaxInfo", "isGstinVerified", "gstinVerified"],
    ["TDSRecord", "isReportedInForm26Q", "reportedInForm26Q"],
    ["TdsAdjustment", "isReportedInForm26Q", "reportedInForm26Q"],
  ])("%s.%s replaces %s", (model, now, was) => {
    expect(fields(model)).toContain(now);
    expect(fields(model)).not.toContain(was);
  });
});

describe("the sidecars read the new names", () => {
  it("names the webhook flag, the outbox instant and the recommendation flag", () => {
    expect(CHECKS).toContain('"isProcessed"');
    expect(CHECKS).toContain('"notBeforeAt"');
    expect(CHECKS).toContain('"isApproved"');
    expect(CHECKS).not.toMatch(/"processed"|"notBefore"|"approved"/);
  });
});
