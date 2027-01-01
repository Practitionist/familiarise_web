/**
 * The facts beside a case. Application errors are for admins only, on screen
 * and in what the server reads; so is the engineering escalation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const mockCan = vi.hoisted(() => vi.fn());
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      viewerId: "op-1",
      can: (surface: string) => mockCan(surface),
    }),
  }),
);
const mockCase: Record<string, unknown> = vi.hoisted(() => ({}));
const mockFindUserIssues = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCase: {
      findFirst: vi.fn(async () => mockCase),
      findMany: vi.fn(async () => []),
    },
  },
}));
vi.mock("../../lib/observability/sentry-issues", () => ({
  findUserIssues: (...args: unknown[]) => mockFindUserIssues(...args),
}));

import { CaseDetails } from "../../components/dashboard/backoffice/support/CaseDetails";
import { readCaseWorkspace } from "../../lib/support/case-workspace";
import type { CaseWorkspace } from "../../types/support-case";

const SENTRY = {
  configured: true,
  issues: [
    {
      shortId: "WEB-5Y",
      title: "TypeError in checkout",
      permalink: "https://sentry.example/issues/5Y",
    },
  ],
};

const data = (patch: Partial<CaseWorkspace> = {}): CaseWorkspace => ({
  key: "c_case-1",
  kind: "case",
  caseId: "case-1",
  subject: "Charged twice",
  reference: "FAM-2026-000001",
  topic: "payments",
  status: "OPEN",
  priority: "HIGH",
  channel: "HUMAN",
  assignee: null,
  sla: null,
  ackDueAt: null,
  resolutionDueAt: null,
  effectiveResolutionDueAt: null,
  reviewDueAt: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  person: {
    id: "u-1",
    name: "Asha Rao",
    role: "LEARNER",
    email: "asha@example.com",
    phone: "+919876543210",
    joinedAt: "2026-01-01T10:00:00.000Z",
  },
  booking: null,
  payment: {
    id: "payment-1",
    amountPaise: 120_000,
    currency: "INR",
    status: "SUCCEEDED",
    createdAt: "2026-11-30T10:00:00.000Z",
    rail: "GATEWAY",
    buyerId: "buyer-1",
    payerName: "Asha Rao",
  },
  organization: null,
  pastCases: [],
  sentryIssues: SENTRY,
  timeline: [],
  attachments: [],
  ...patch,
});

const STAFF = new Set(["tickets.manage", "users.read", "payments.read"]);
const ADMIN = new Set([...STAFF, "engineering.escalate", "refunds.manage"]);

function renderColumn(
  role: ReadonlySet<string>,
  patch?: Partial<CaseWorkspace>,
) {
  mockCan.mockImplementation((surface: string) => role.has(surface));
  render(<CaseDetails data={data(patch)} />);
}

beforeEach(() => vi.clearAllMocks());

describe("for staff", () => {
  it("renders no application errors", () => {
    renderColumn(STAFF);
    expect(screen.queryByText("Recent errors")).not.toBeInTheDocument();
    expect(screen.queryByText(/WEB-5Y/)).not.toBeInTheDocument();
  });

  it("offers the requester's email and phone to copy", () => {
    renderColumn(STAFF);
    expect(
      screen.getByRole("button", { name: "Copy email" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy phone number" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Call" })).toHaveAttribute(
      "href",
      "tel:+919876543210",
    );
  });

  it("opens the payment and the person from their facts", () => {
    renderColumn(STAFF);
    expect(screen.getByRole("link", { name: "Open payment" })).toHaveAttribute(
      "href",
      "/dashboard/staff/payments/payment-1?case=case-1",
    );
    expect(screen.getByRole("link", { name: "Open person" })).toHaveAttribute(
      "href",
      "/dashboard/staff/users/u-1?case=case-1",
    );
  });
});

describe("for an admin", () => {
  it("shows the errors", () => {
    renderColumn(ADMIN);
    expect(screen.getByText("Recent errors")).toBeInTheDocument();
    expect(screen.getByText(/WEB-5Y/)).toBeInTheDocument();
  });

  it("says nothing when error triage is not set up", () => {
    renderColumn(ADMIN, { sentryIssues: { configured: false, issues: null } });
    expect(screen.queryByText("Recent errors")).not.toBeInTheDocument();
    expect(screen.queryByText(/not configured/)).not.toBeInTheDocument();
  });
});

describe("what the server reads", () => {
  beforeEach(() => {
    const now = new Date();
    Object.assign(mockCase, {
      id: "case-1",
      title: "Charged twice",
      referenceNumber: "FAM-2026-000001",
      category: "CHARGED_TWICE",
      issueType: null,
      status: "OPEN",
      priority: "MEDIUM",
      activeChannel: "HUMAN",
      assignedTo: null,
      ackDueAt: null,
      acknowledgedAt: now,
      resolutionDueAt: null,
      resolvedAt: null,
      awaitingUserSince: null,
      pausedSeconds: 0,
      statutoryDueAt: null,
      reopenedAt: null,
      lastMessageAt: null,
      createdAt: now,
      updatedAt: now,
      description: "",
      appointmentId: null,
      requesterUserId: "u-1",
      externalRequesterEmail: null,
      externalRequesterName: null,
      callbackPhone: null,
      requester: {
        id: "u-1",
        name: "Asha Rao",
        email: "asha@example.com",
        phone: null,
        role: "LEARNER",
        createdAt: now,
      },
      organization: null,
      subjects: [],
      messages: [],
      events: [],
      decisions: [],
    });
    mockFindUserIssues.mockResolvedValue(SENTRY);
  });

  it("does not read or send the requester's errors for staff", async () => {
    const ws = await readCaseWorkspace(
      { kind: "case", id: "case-1" },
      { showContact: true, showPayment: true, showErrors: false },
    );
    expect(mockFindUserIssues).not.toHaveBeenCalled();
    expect(ws).not.toBeNull();
    expect(ws?.sentryIssues).toBeUndefined();
    expect(JSON.stringify(ws)).not.toContain("WEB-5Y");
  });

  it("reads them for a viewer who can escalate", async () => {
    const ws = await readCaseWorkspace(
      { kind: "case", id: "case-1" },
      { showContact: true, showPayment: true, showErrors: true },
    );
    expect(mockFindUserIssues).toHaveBeenCalledTimes(1);
    expect(ws?.sentryIssues).toEqual(SENTRY);
  });
});
