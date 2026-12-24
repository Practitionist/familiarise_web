/**
 * Staff support wording: an outbound request that joins an open case says so,
 * countdowns read in days from 48 hours, and a passed resolution date reads past.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockToast = vi.hoisted(() => vi.fn());
const mockPush = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({ basePath: "/dashboard/staff" }),
  }),
);
vi.mock(
  "../../components/dashboard/backoffice/support/UserSearchCombobox",
  () => ({
    UserSearchCombobox: ({
      onChange,
    }: {
      onChange: (u: { id: string; name: string; email: string }) => void;
    }) => (
      <button
        type="button"
        onClick={() =>
          onChange({ id: "u_1", name: "Patrick", email: "p@example.com" })
        }
      >
        Pick customer
      </button>
    ),
  }),
);

const mockCase: Record<string, unknown> = vi.hoisted(() => ({}));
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
  findUserIssues: async () => [],
}));

import { readCaseWorkspace } from "../../lib/support/case-workspace";
import { StaffSupportComposeDialog } from "../../components/dashboard/backoffice/support/StaffSupportComposeDialog";
import { caseDeadlines, nearestDeadlineChip } from "../../lib/support/sla-hint";
import { OUTBOUND_ISSUE_TYPES } from "../../lib/support/case-topic";
import { ISSUE_TYPE_LABELS } from "../../utils/supportTicketUrl";
import { slaStateOf, type SlaClock } from "../../lib/support/sla";

const HOUR = 3_600_000;
const NOW = new Date("2026-11-12T12:52:00.000Z");
const clock = (patch: Partial<SlaClock>): SlaClock => ({
  status: "IN_PROGRESS",
  ackDueAt: null,
  acknowledgedAt: new Date(NOW.getTime() - HOUR),
  resolutionDueAt: null,
  resolvedAt: null,
  awaitingUserSinceAt: null,
  pausedSeconds: 0,
  statutoryDueAt: null,
  reopenedAt: null,
  ...patch,
});
const dueIn = (ms: number) =>
  slaStateOf(clock({ resolutionDueAt: new Date(NOW.getTime() + ms) }), NOW);

describe("support countdowns", () => {
  it("reads hours under two days and days with hours from 48 hours up", () => {
    const label = (ms: number) => nearestDeadlineChip(dueIn(ms))?.label;
    expect(label(47 * HOUR)).toBe("Resolve in 47h");
    expect(label(48 * HOUR)).toBe("Resolve in 2d");
    expect(label(50 * HOUR)).toBe("Resolve in 2d 2h");
    expect(label(168 * HOUR)).toBe("Resolve in 7d");
  });

  it("says how long a passed resolution date is past, in a critical tone", () => {
    expect(nearestDeadlineChip(dueIn(5 * HOUR))).toEqual({
      label: "Resolve in 5h",
      tone: "warning",
    });
    expect(nearestDeadlineChip(dueIn(-2 * HOUR))).toEqual({
      label: "Resolution past by 2h",
      tone: "critical",
    });
    const resolved = slaStateOf(
      clock({
        status: "RESOLVED",
        resolvedAt: NOW,
        resolutionDueAt: new Date(NOW.getTime() - HOUR),
      }),
      NOW,
    );
    expect(nearestDeadlineChip(resolved)).toBeNull();
  });
});

describe("case workspace deadline", () => {
  it("serves the resolution deadline the SLA is judged against, pauses included", async () => {
    // Due 2 hours ago as stored, but the case waited 5 hours on the customer.
    Object.assign(mockCase, {
      id: "case-9",
      title: "Refund",
      referenceNumber: "FAM-2026-000009",
      category: "REFUND_REQUEST",
      issueType: null,
      status: "IN_PROGRESS",
      priority: "MEDIUM",
      activeChannel: "HUMAN",
      assignedTo: null,
      ackDueAt: null,
      acknowledgedAt: new Date(Date.now() - 10 * HOUR),
      resolutionDueAt: new Date(Date.now() - 2 * HOUR),
      resolvedAt: null,
      awaitingUserSinceAt: null,
      pausedSeconds: 5 * 3600,
      statutoryDueAt: null,
      reopenedAt: null,
      lastMessageAt: null,
      createdAt: new Date(Date.now() - 48 * HOUR),
      updatedAt: new Date(),
      description: "",
      appointmentId: null,
      requesterUserId: "u_1",
      externalRequesterEmail: null,
      externalRequesterName: null,
      callbackPhone: null,
      requester: {
        id: "u_1",
        name: "Patrick",
        email: "p@example.com",
        phone: null,
        role: "LEARNER",
        createdAt: new Date(),
      },
      organization: null,
      subjects: [],
      messages: [],
      events: [],
    });
    const ws = await readCaseWorkspace(
      { kind: "case", id: "case-9" },
      { showContact: false, showPayment: false, showErrors: false },
    );
    const stored = Date.parse(ws!.resolutionDueAt!);
    expect(Date.parse(ws!.effectiveResolutionDueAt!) - stored).toBe(5 * HOUR);
    // Judged against the paused deadline, the case is still three hours ahead.
    const [nearest] = caseDeadlines(ws!.sla);
    expect(nearest.kind).toBe("resolution");
    expect(nearest.ms).toBeGreaterThan(2 * HOUR);
  });
});

describe("StaffSupportComposeDialog", () => {
  beforeAll(() => {
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    mockToast.mockClear();
  });

  async function submitWith(body: unknown, status: number) {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status,
      json: async () => body,
    });
    const onOpenChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StaffSupportComposeDialog open onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pick customer" }));
    fireEvent.change(screen.getByLabelText("Subject *"), {
      target: { value: "Your GST invoice" },
    });
    fireEvent.change(screen.getByLabelText("Message *"), {
      target: { value: "We corrected the GSTIN on it." },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create request/ }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  }

  it("names the open case a request was added to, with a link", async () => {
    await submitWith(
      {
        data: { id: "case-7", referenceNumber: "FAM-2026-000007" },
        reused: true,
        dedupeReason: "open_scope",
      },
      200,
    );
    expect(mockToast).toHaveBeenCalledTimes(1);
    const notice = mockToast.mock.calls[0][0];
    expect(notice.title).toBe(
      "Added to FAM-2026-000007 because this customer already has an open case",
    );
    expect(notice.action.props.children).toBe("Open case");
    notice.action.props.onClick();
    expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/support/c_case-7");
  });

  it("starts from the customer and subject it is given, so only the message is left to write", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        data: { id: "case-10", referenceNumber: "FAM-2026-000010" },
        reused: false,
        dedupeReason: null,
      }),
    });
    global.fetch = fetchMock;
    const onOpenChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StaffSupportComposeDialog
          open
          onOpenChange={onOpenChange}
          initial={{
            user: {
              id: "u_asha",
              name: "Asha Rao",
              email: "asha@example.test",
              role: "LEARNER",
            },
            title: "Calendar sync",
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("Subject *")).toHaveValue("Calendar sync");
    fireEvent.change(screen.getByLabelText("Message *"), {
      target: { value: "Thanks for the suggestion; here is where it stands." },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create request/ }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      requesterUserId: "u_asha",
      title: "Calendar sync",
      description: "Thanks for the suggestion; here is where it stands.",
    });
  });

  it("says before sending that an open case takes the message as a reply", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StaffSupportComposeDialog open onOpenChange={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("Message *")).toHaveAccessibleDescription(
      /If the customer already has an open case of this issue type, it is added there as a reply they can see/,
    );
  });

  it("stays quiet for a new case", async () => {
    await submitWith(
      {
        data: { id: "case-8", referenceNumber: "FAM-2026-000008" },
        reused: false,
        dedupeReason: null,
      },
      201,
    );
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("offers the allowlisted issue types under their inbox topic and posts the pick as issue type and category", async () => {
    window.HTMLElement.prototype.hasPointerCapture = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        data: { id: "case-9", referenceNumber: "FAM-2026-000009" },
        reused: false,
        dedupeReason: null,
      }),
    });
    const onOpenChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StaffSupportComposeDialog open onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    );
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Issue type *" }), {
      key: "Enter",
    });
    const options = (await screen.findAllByRole("option")).map(
      (option) => option.textContent,
    );
    expect([...options].sort()).toEqual(
      OUTBOUND_ISSUE_TYPES.map((type) => ISSUE_TYPE_LABELS[type]).sort(),
    );
    // Grouped under the inbox's topic names, payments first.
    expect(
      screen.getAllByRole("group").map((group) => group.textContent),
    ).toEqual([
      expect.stringMatching(/^Payments/),
      expect.stringMatching(/^Technical/),
      expect.stringMatching(/^Documents/),
      expect.stringMatching(/^Account/),
      expect.stringMatching(/^General inquiry/),
      expect.stringMatching(/^Other/),
    ]);
    fireEvent.click(
      screen.getByRole("option", { name: "TDS certificate (Form 16A)" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Pick customer" }));
    fireEvent.change(screen.getByLabelText("Subject *"), {
      target: { value: "Your Form 16A" },
    });
    fireEvent.change(screen.getByLabelText("Message *"), {
      target: { value: "It is attached." },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create request/ }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const [, init] = vi.mocked(global.fetch, { deep: true }).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      issueType: "TDS_CERTIFICATE",
      category: "TDS_CERTIFICATE",
      requesterUserId: "u_1",
    });
  });
});
