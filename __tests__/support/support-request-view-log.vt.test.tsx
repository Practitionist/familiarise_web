import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { SupportRequestView } from "../../components/dashboard/shared/support/SupportRequestView";
import { supportKeys } from "../../lib/support/support-keys";
import { DisplayZoneProvider } from "../../lib/time/zoned-format";

const articles = {
  payments: [],
  cancellation: [],
  scheduling: [],
  session: [],
  removal: [],
  privacy: [],
  technical: [],
  recordings: [],
  documents: [],
  account: [],
  organisation: [],
  general: [],
  other: [],
};

const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: [] }),
  });
});
afterEach(() => {
  global.fetch = originalFetch;
});

it("renders the customer request thread as a labelled log, with booking context", () => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(supportKeys.ownCase("case-1"), {
    key: "c_case-1",
    caseId: "case-1",
    appointmentId: "appt-1",
    canReply: false,
    subject: "Session problem",
    reference: "SR-1",
    topic: "session",
    status: "OPEN",
    createdAt: "2026-10-20T12:00:00.000Z",
    payment: null,
    organization: null,
    timeline: [
      {
        id: "m1",
        author: "USER",
        authorName: null,
        body: "The expert never joined",
        internal: false,
        at: "2026-10-20T12:00:00.000Z",
      },
    ],
  });
  render(
    <QueryClientProvider client={qc}>
      <SupportRequestView
        caseKey="c_case-1"
        requestsHref="/dashboard/consultee/p1/support"
        appointmentsBase="/dashboard/consultee/p1/appointments"
        articles={articles}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("log", { name: "Conversation" })).toHaveTextContent(
    "The expert never joined",
  );
  expect(screen.getByRole("link", { name: "Go to booking" })).toHaveAttribute(
    "href",
    "/dashboard/consultee/p1/appointments/appt-1",
  );
  expect(screen.getAllByText(/^Our team will reply/)).toHaveLength(2);
  qc.clear();
});

it("drops the reply-by line once the team has replied", () => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(supportKeys.ownCase("case-1"), {
    key: "c_case-1",
    caseId: "case-1",
    appointmentId: null,
    canReply: false,
    subject: "Session problem",
    reference: "SR-1",
    topic: "session",
    status: "IN_PROGRESS",
    ackDueAt: "2026-10-20T13:00:00.000Z",
    firstReplyAt: "2026-10-20T12:30:00.000Z",
    createdAt: "2026-10-20T12:00:00.000Z",
    payment: null,
    organization: null,
    timeline: [],
  });
  render(
    <QueryClientProvider client={qc}>
      <SupportRequestView
        caseKey="c_case-1"
        requestsHref="/dashboard/consultee/p1/support"
        articles={articles}
      />
    </QueryClientProvider>,
  );
  expect(screen.queryByText(/^Our team/)).not.toBeInTheDocument();
  qc.clear();
});

describe("a resolved request", () => {
  const resolvedCase = {
    key: "c_case-1",
    caseId: "case-1",
    appointmentId: null,
    canReply: true,
    subject: "Session problem",
    reference: "SR-1",
    topic: "session",
    status: "RESOLVED",
    resolvedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    createdAt: "2026-10-20T12:00:00.000Z",
    payment: null,
    organization: null,
    timeline: [],
  };
  const resolution = (decisions: unknown[]) => ({
    decisions,
    recommendations: [],
    holds: [],
    evidenceRequests: [],
    recipients: [],
    canManage: false,
    canExecuteMoney: false,
    canManageHolds: false,
    canVoidRecommendations: false,
    refundLimitPaise: null,
    ownershipScope: "PERSONAL",
    updatedAt: "2026-10-20T12:00:00.000Z",
    caseKind: "INCIDENT",
    isAppeal: false,
    legalHoldAt: null,
    isAdmin: false,
  });
  function renderResolved(
    decisions: unknown[],
    overrides: Record<string, unknown> = {},
  ) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    qc.setQueryData(supportKeys.ownCase("case-1"), resolvedCase);
    qc.setQueryData(supportKeys.resolution("case-1"), {
      ...resolution(decisions),
      ...overrides,
    });
    render(
      <QueryClientProvider client={qc}>
        <SupportRequestView
          caseKey="c_case-1"
          requestsHref="/dashboard/consultee/p1/support"
          articles={articles}
        />
      </QueryClientProvider>,
    );
    return qc;
  }

  it("says a reply won't reopen it and reopens only on This didn't fix it", async () => {
    const qc = renderResolved([]);
    expect(screen.getByText(/Your reply won't reopen it/)).toBeInTheDocument();
    expect(screen.queryByText(/^Our team/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Replying reopens it/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "This didn't fix it" }));
    await waitFor(() =>
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/support/cases/case-1/messages",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const call = (global.fetch as Mock).mock.calls.find(
      ([url]) => url === "/api/support/cases/case-1/messages",
    );
    expect(JSON.parse(call?.[1].body)).toMatchObject({
      body: "This didn't fix my problem.",
      reopen: true,
    });
    qc.clear();
  });

  it("offers only the appeal once a decision is recorded", () => {
    const qc = renderResolved([
      {
        id: "dec_1",
        outcome: "NO_REMEDY",
        explanation: "Delivered as booked.",
        createdAt: "2026-10-20T12:00:00.000Z",
        appealUntil: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        supersedesDecisionId: null,
      },
    ]);
    expect(
      screen.queryByRole("button", { name: "This didn't fix it" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Appeal by / })).toHaveAttribute(
      "href",
      "#support-case-resolution",
    );
    qc.clear();
  });

  it("offers no further appeal on a decision that already decides an appeal", () => {
    const qc = renderResolved(
      [
        {
          id: "dec_appeal",
          outcome: "UPHELD",
          explanation: "The original decision stands.",
          createdAt: "2026-10-20T12:00:00.000Z",
          appealUntil: new Date(Date.now() + 3 * 86_400_000).toISOString(),
          supersedesDecisionId: null,
        },
      ],
      { isAppeal: true },
    );
    expect(
      screen.queryByRole("link", { name: /^Appeal by / }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "This didn't fix it" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Appeal this decision" }),
    ).not.toBeInTheDocument();
    qc.clear();
  });
});

it("names the reported session on a session's page, not the booking's next session", () => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(supportKeys.thread("appt-1", "occ-14"), {
    thread: null,
    intents: [{ category: "NO_SHOW", title: "The expert didn't join" }],
    booking: {
      title: "Python class",
      kind: "CLASS",
      // The next session, which the card must not name here.
      startsAt: "2026-11-26T11:30:00.000Z",
      paymentId: null,
      organizationId: null,
    },
    reportSessions: [
      {
        id: "occ-14",
        startsAt: "2026-11-14T11:30:00.000Z",
        endsAt: "2026-11-14T12:30:00.000Z",
      },
    ],
  });
  // The viewer's zone, as each customer dashboard's layout provides it.
  render(
    <DisplayZoneProvider zone="Asia/Kolkata">
      <QueryClientProvider client={qc}>
        <SupportRequestView
          caseKey="b_appt-1"
          occurrence="occ-14"
          requestsHref="/dashboard/consultee/p1/support"
          appointmentsBase="/dashboard/consultee/p1/appointments"
          articles={articles}
        />
      </QueryClientProvider>
    </DisplayZoneProvider>,
  );
  expect(
    screen.getByText("Report about your 14 Nov 2026, 5:00 pm IST session"),
  ).toBeInTheDocument();
  expect(screen.queryByText(/26 Nov 2026/)).not.toBeInTheDocument();
  qc.clear();
});

it("shows a refund on its way with the usual wait, and a settled one with its day", () => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(supportKeys.ownCase("case-1"), {
    key: "c_case-1",
    caseId: "case-1",
    appointmentId: null,
    canReply: false,
    subject: "Session problem",
    reference: "SR-1",
    topic: "session",
    status: "RESOLVED",
    createdAt: "2026-10-20T12:00:00.000Z",
    payment: null,
    organization: null,
    timeline: [],
    refunds: [
      {
        id: "r1",
        amountPaise: 40_000,
        returnedTo: "BANK",
        state: "ON_ITS_WAY",
        settledAt: null,
      },
      {
        id: "r2",
        amountPaise: 15_000,
        returnedTo: "BANK",
        state: "REFUNDED",
        settledAt: "2026-10-22T06:00:00.000Z",
      },
      {
        id: "r3",
        amountPaise: 25_000,
        returnedTo: "ORGANISATION",
        state: "REFUNDED",
        settledAt: "2026-10-23T06:00:00.000Z",
      },
      {
        id: "r4",
        amountPaise: 0,
        returnedTo: "CREDITS",
        state: "REFUNDED",
        settledAt: "2026-10-24T06:00:00.000Z",
      },
    ],
  });
  render(
    <DisplayZoneProvider zone="Asia/Kolkata">
      <QueryClientProvider client={qc}>
        <SupportRequestView
          caseKey="c_case-1"
          requestsHref="/dashboard/consultee/p1/support"
          articles={articles}
        />
      </QueryClientProvider>
    </DisplayZoneProvider>,
  );
  const refunds = screen.getByRole("region", { name: "Refunds" });
  expect(refunds).toHaveTextContent("Refund on its way");
  expect(refunds).toHaveTextContent("₹400.00");
  expect(refunds).toHaveTextContent("usually 5 to 7 working days");
  expect(refunds).toHaveTextContent("Refunded on 22 Oct 2026");
  expect(refunds).toHaveTextContent("₹150.00");
  expect(refunds).toHaveTextContent(
    "Returned to the paying organisation on 23 Oct 2026 · ₹250.00",
  );
  expect(refunds).toHaveTextContent("Credits returned on 24 Oct 2026");
  expect(refunds).not.toHaveTextContent("₹0.00");
  qc.clear();
});
