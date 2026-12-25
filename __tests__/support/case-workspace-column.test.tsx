/**
 * The case's right-hand column: Act first with the actions in view, then
 * Context. Application errors and the engineering escalation are for admins
 * only, on screen and in what the server reads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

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
vi.mock("../../components/support/resolution/StaffCaseResolution", () => ({
  StaffCaseResolution: ({ refundHref }: { refundHref?: string }) => (
    <div data-testid="resolution" data-refund-href={refundHref ?? ""} />
  ),
}));
vi.mock("../../components/dashboard/backoffice/support/CaseChatPanel", () => ({
  CaseChatPanel: () => null,
}));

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
  const onResolve = vi.fn();
  render(
    <CaseDetails data={data(patch)} resolving={false} onResolve={onResolve} />,
  );
  return onResolve;
}

beforeEach(() => vi.clearAllMocks());

describe("for staff", () => {
  it("renders no application errors and no engineering escalation", () => {
    renderColumn(STAFF);
    expect(screen.queryByText("Recent errors")).not.toBeInTheDocument();
    expect(screen.queryByText(/WEB-5Y/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Escalate to Engineering/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Engineering")).not.toBeInTheDocument();
  });

  it("puts Act above Context with the actions in view while the case is open", () => {
    const onResolve = renderColumn(STAFF);
    const headings = screen
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(["Act", "Context"]);
    expect(screen.getByTestId("resolution")).toBeInTheDocument();
    expect(screen.getByTestId("resolution")).toHaveAttribute(
      "data-refund-href",
      "",
    );
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it("shows the payment once, in the header, not again under Context", () => {
    renderColumn(STAFF);
    expect(screen.queryByText("Payment")).not.toBeInTheDocument();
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
});

describe("for an admin", () => {
  it("keeps the errors and the escalation under Context, without the explainer", () => {
    renderColumn(ADMIN);
    expect(screen.getByText("Recent errors")).toBeInTheDocument();
    expect(screen.getByText(/WEB-5Y/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Escalate to Engineering/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/pre-filled bug report/)).not.toBeInTheDocument();
  });

  it("says nothing when error triage is not set up", () => {
    renderColumn(ADMIN, { sentryIssues: { configured: false, issues: null } });
    expect(screen.queryByText("Recent errors")).not.toBeInTheDocument();
    expect(screen.queryByText(/not configured/)).not.toBeInTheDocument();
  });

  it("hands the refund-on-payment link to the Act section", () => {
    renderColumn(ADMIN);
    expect(screen.getByTestId("resolution")).toHaveAttribute(
      "data-refund-href",
      "/dashboard/staff/payments/payment-1?refund=1",
    );
  });
});

it("folds Act away on a settled case until the operator asks for it", () => {
  renderColumn(STAFF, { status: "RESOLVED" });
  expect(screen.queryByTestId("resolution")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show actions" }));
  expect(screen.getByTestId("resolution")).toBeInTheDocument();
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
