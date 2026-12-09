/** @jest-environment node */

/**
 * The outbound request dialog offers an allowlist of issue types, grouped by
 * inbox topic: each one is an issue type the create route accepts and files
 * under exactly one topic.
 */

jest.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: jest.fn(async () => ({
    session: { user: { id: "staff-1", role: "STAFF" } },
  })),
}));
jest.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  spamLimiter: { id: "spam" },
  applyRateLimit: jest.fn(async () => null),
}));
jest.mock("../../lib/support/case-service", () => ({
  ...jest.requireActual("../../lib/support/case-service"),
  createOrReuseSupportCase: jest.fn(async () => ({
    supportCase: { id: "case-1" },
    reused: false,
    dedupeReason: null,
  })),
  readSupportCaseForViewer: jest.fn(async () => ({ id: "case-1" })),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    membership: { findFirst: jest.fn(), findMany: jest.fn(async () => []) },
    appointment: { findUnique: jest.fn() },
    payment: { findFirst: jest.fn() },
  },
}));

import { SupportIssueType } from "@prisma/client";
import { NextRequest } from "next/server";

import { POST } from "../../app/api/support/cases/route";
import { createOrReuseSupportCase } from "../../lib/support/case-service";
import {
  CASE_TOPICS,
  OUTBOUND_ISSUE_TYPES,
  outboundIssueTypesByTopic,
  ticketTopic,
} from "../../lib/support/case-topic";
import { ISSUE_TYPE_LABELS } from "../../utils/supportTicketUrl";

const groups = outboundIssueTypesByTopic();

beforeEach(() => jest.clearAllMocks());

it("offers the ten issue types the dialog has always offered", () => {
  expect([...OUTBOUND_ISSUE_TYPES].sort()).toEqual(
    [
      "ACCOUNT_ISSUE",
      "BILLING_QUESTION",
      "DOCUMENT_ISSUE",
      "GENERAL_INQUIRY",
      "OTHER",
      "PAN_CARD_MISMATCH",
      "REFUND_REQUEST",
      "TAX_GST",
      "TDS_CERTIFICATE",
      "TECHNICAL_ISSUES",
    ].sort(),
  );
});

it.each(OUTBOUND_ISSUE_TYPES)(
  "%s is an issue type the create route accepts, stored as both issue type and category",
  async (issueType) => {
    expect(Object.values(SupportIssueType)).toContain(issueType);
    const response = await POST(
      new NextRequest("https://test/api/support/cases", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requesterUserId: "customer-1",
          title: "Your invoice",
          description: "We corrected it.",
          issueType,
          category: issueType,
          priority: "MEDIUM",
          activeChannel: "HUMAN",
          clientIntakeId: "intake-1",
        }),
      }),
    );
    expect(response.status).toBe(201);
    expect(createOrReuseSupportCase).toHaveBeenCalledWith(
      expect.objectContaining({ issueType, category: issueType }),
    );
  },
);

it.each(OUTBOUND_ISSUE_TYPES)(
  "%s sits under exactly one topic, the one the inbox files it as",
  (issueType) => {
    const holding = groups.filter((group) =>
      group.issueTypes.includes(issueType),
    );
    expect(holding).toHaveLength(1);
    expect(holding[0].topic).toBe(
      ticketTopic({ category: issueType, issueType }),
    );
    expect(ISSUE_TYPE_LABELS[issueType]).toBeTruthy();
  },
);

it("lists the groups in the inbox's topic order with no empty group", () => {
  const order = groups.map((group) => group.topic);
  expect(order).toEqual(CASE_TOPICS.filter((topic) => order.includes(topic)));
  expect(groups.every((group) => group.issueTypes.length > 0)).toBe(true);
  expect(groups.flatMap((group) => group.issueTypes).sort()).toEqual(
    [...OUTBOUND_ISSUE_TYPES].sort(),
  );
});
