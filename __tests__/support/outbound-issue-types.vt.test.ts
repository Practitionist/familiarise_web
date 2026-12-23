/** @vitest-environment node */

/**
 * The outbound request dialog offers an allowlist of issue types, grouped by
 * inbox topic: each one is an issue type the create route accepts and files
 * under exactly one topic. The route refuses any other issue type on a case
 * staff open for a customer, and no one else's filing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "staff-1", role: "STAFF" } },
    };
  }),
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: {
        user: { id: "staff-1", role: "STAFF", email: "Staff.One@example.test" },
      },
    };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  spamLimiter: { id: "spam" },
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("../../lib/support/case-service", async () => ({
  ...(await vi.importActual<typeof import("../../lib/support/case-service")>(
    "../../lib/support/case-service",
  )),
  createOrReuseSupportCase: vi.fn(async function () {
    return {
      supportCase: { id: "case-1" },
      reused: false,
      dedupeReason: null,
    };
  }),
  readSupportCaseForViewer: vi.fn(async function () {
    return { id: "case-1" };
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: { findFirst: vi.fn(), findMany: vi.fn(async () => []) },
    user: {
      findFirst: vi.fn(async function () {
        return { id: "customer-1" };
      }),
      findUnique: vi.fn(async function () {
        return { id: "customer-1" };
      }),
    },
    appointment: { findUnique: vi.fn() },
    payment: { findFirst: vi.fn() },
  },
}));

import { SupportIssueType } from "@prisma/client";
import { NextRequest } from "next/server";

import { POST } from "../../app/api/support/cases/route";
import { POST as postTicket } from "../../app/api/support/tickets/route";
import { requireApiAuth } from "../../lib/auth-helpers";
import { createOrReuseSupportCase } from "../../lib/support/case-service";
import {
  CASE_TOPICS,
  OUTBOUND_ISSUE_TYPES,
  outboundIssueTypesByTopic,
  ticketTopic,
} from "../../lib/support/case-topic";
import { ISSUE_TYPE_LABELS } from "../../utils/supportTicketUrl";

const groups = outboundIssueTypesByTopic();

const OTHER_ISSUE_TYPES = Object.values(SupportIssueType).filter(
  (issueType) => !OUTBOUND_ISSUE_TYPES.some((offered) => offered === issueType),
);

const signIn = (id: string, role: string) =>
  vi
    .mocked(requireApiAuth, { deep: true })
    .mockResolvedValue({ session: { user: { id, role } } } as never);

const post = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("https://test/api/support/cases", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Your invoice",
        description: "We corrected it.",
        clientIntakeId: "intake-1",
        ...body,
      }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  signIn("staff-1", "STAFF");
});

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

describe("an issue type the dialog does not offer", () => {
  it("is every issue type outside the allowlist", () => {
    expect(OTHER_ISSUE_TYPES.length).toBeGreaterThan(0);
    expect(OTHER_ISSUE_TYPES.length + OUTBOUND_ISSUE_TYPES.length).toBe(
      Object.values(SupportIssueType).length,
    );
  });

  it.each(OTHER_ISSUE_TYPES)(
    "%s is refused on a case staff open for a customer, and nothing is created",
    async (issueType) => {
      const response = await post({
        requesterUserId: "customer-1",
        issueType,
        category: issueType,
        priority: "MEDIUM",
        activeChannel: "HUMAN",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: "VALIDATION_FAILED",
        error:
          "A request opened for a customer cannot use this issue type. Choose one from the list.",
        detail: { issueType },
      });
      expect(createOrReuseSupportCase).not.toHaveBeenCalled();
    },
  );

  it.each(OTHER_ISSUE_TYPES)(
    "%s is still accepted from a customer opening their own case",
    async (issueType) => {
      signIn("customer-1", "USER");
      const response = await post({ issueType, category: issueType });
      expect(response.status).toBe(201);
      expect(createOrReuseSupportCase).toHaveBeenCalledWith(
        expect.objectContaining({
          issueType,
          category: issueType,
          requesterUserId: "customer-1",
          submitterUserId: "customer-1",
          initialSender: "USER",
        }),
      );
    },
  );

  it("is still accepted from a staff member filing a case of their own", async () => {
    const [issueType] = OTHER_ISSUE_TYPES;
    for (const own of [{}, { requesterUserId: "staff-1" }]) {
      const response = await post({ ...own, issueType, category: issueType });
      expect(response.status).toBe(201);
    }
    expect(createOrReuseSupportCase).toHaveBeenCalledTimes(2);
  });

  it("does not stop a request for a customer that names no issue type", async () => {
    const response = await post({
      requesterUserId: "customer-1",
      category: "GENERAL_INQUIRY",
    });
    expect(response.status).toBe(201);
    expect(createOrReuseSupportCase).toHaveBeenCalledWith(
      expect.objectContaining({ category: "GENERAL_INQUIRY" }),
    );
  });
});

describe("a statutory complaint category on the generic create route", () => {
  it.each([
    ["GRIEVANCE", {}],
    ["PRIVACY_COMPLAINT", {}],
    [
      "PRIVACY_COMPLAINT",
      { ownershipScope: "ORG_OPERATIONS", organizationId: "org-1" },
    ],
  ])(
    "refuses %s from staff (%j): it is filed only through its own intake",
    async (category, scope) => {
      const response = await post({
        requesterUserId: "customer-1",
        issueType: "GENERAL_INQUIRY",
        category,
        activeChannel: "HUMAN",
        ...scope,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: "VALIDATION_FAILED",
      });
      expect(createOrReuseSupportCase).not.toHaveBeenCalled();
    },
  );
});

describe("the staff-only outbound door, POST /api/support/tickets", () => {
  const post = (body: Record<string, unknown>) =>
    postTicket(
      new NextRequest("https://test/api/support/tickets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Your invoice",
          description: "We corrected it.",
          ...body,
        }),
      }),
    );

  it.each(OTHER_ISSUE_TYPES)(
    "refuses %s for a customer with the same 400, and nothing is created",
    async (issueType) => {
      const response = await post({ targetUserId: "customer-1", issueType });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: "VALIDATION_FAILED",
        error:
          "A request opened for a customer cannot use this issue type. Choose one from the list.",
        detail: { issueType },
      });
      expect(createOrReuseSupportCase).not.toHaveBeenCalled();
    },
  );

  it.each(OUTBOUND_ISSUE_TYPES)(
    "opens a case for a customer under %s",
    async (issueType) => {
      const response = await post({ targetUserId: "customer-1", issueType });
      expect(response.status).toBe(201);
      expect(createOrReuseSupportCase).toHaveBeenCalledWith(
        expect.objectContaining({ issueType, initialSender: "AGENT" }),
      );
    },
  );

  it("opens a case that names no issue type", async () => {
    const response = await post({ targetUserId: "customer-1" });
    expect(response.status).toBe(201);
    expect(createOrReuseSupportCase).toHaveBeenCalledTimes(1);
  });

  it("does not restrict a staff member who names themselves, by id or by email", async () => {
    const [issueType] = OTHER_ISSUE_TYPES;
    for (const targetUserId of ["staff-1", "staff.one@EXAMPLE.test"]) {
      const response = await post({ targetUserId, issueType });
      expect(response.status).toBe(201);
    }
    expect(createOrReuseSupportCase).toHaveBeenCalledTimes(2);
  });
});
