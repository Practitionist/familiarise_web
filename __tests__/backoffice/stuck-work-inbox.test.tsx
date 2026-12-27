/**
 * System health's Backlog: each watched queue is read oldest first and one
 * page at a time, only a queue that holds work is shown, and a row carries the
 * action its route takes (refund a parked capture, requeue a gateway event,
 * retry an email). Failed emails are listed only here, and the ticked ones are
 * sent again in one request.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import * as React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { z } from "zod";

// A rendered test here draws a 25-row page as a table and as cards, opens a dialog over it and
// walks it by role: about a second alone, and past the default 5 seconds beside other workers.
vi.setConfig({ testTimeout: 20_000 });

const HOUR = vi.hoisted(() => 60 * 60 * 1000);
const mockNow = vi.hoisted(() => new Date("2026-11-01T10:00:00Z"));

type Args = {
  orderBy: Array<Record<string, "asc" | "desc">>;
  take: number;
  skip?: number;
};
const mockRows = vi.hoisted(
  () => (rows: Array<Record<string, unknown>>, field: string) =>
    vi.fn(async ({ orderBy, take, skip = 0 }: Args) => {
      const at = (r: Record<string, unknown>) => (r[field] as Date).getTime();
      const asc = [...rows].sort((a, b) => at(a) - at(b));
      return (orderBy[0][field] === "asc" ? asc : asc.reverse()).slice(
        skip,
        skip + take,
      );
    }),
);
/** The second oldest carries a credential, which is never sent again; the third has a two-word type. */
const mockEmailType = vi.hoisted(() => (i: number) => {
  if (i === 1) return "PASSWORD_RESET";
  return i === 2 ? "APPOINTMENT_RESCHEDULED" : "BOOKING";
});
const mockEmails = vi.hoisted(() =>
  Array.from({ length: 60 }, (_, i) => ({
    id: `e${String(i).padStart(2, "0")}`,
    recipient: "learner@example.com",
    emailType: mockEmailType(i),
    status: "DEAD_LETTER",
    attempts: 5,
    lastError: "bounced",
    nextRetryAt: null,
    resendId: null,
    sentAt: null,
    firstAttemptAt: null,
    createdAt: new Date(mockNow.getTime() - (100 - i) * HOUR),
    updatedAt: new Date(mockNow.getTime() - (100 - i) * HOUR),
  })),
);
const mockDisputes = vi.hoisted(() => [
  {
    id: "d-late",
    paymentId: "p1",
    status: "NEEDS_RESPONSE",
    dueAt: new Date(mockNow.getTime() - 42 * 24 * HOUR),
  },
  {
    id: "d-soon",
    paymentId: "p2",
    status: "NEEDS_RESPONSE",
    dueAt: new Date(mockNow.getTime() + 5 * HOUR),
  },
]);
const mockWebhooks = vi.hoisted(() => [
  {
    id: "wh-gave-up",
    eventType: "payment.captured",
    receivedAt: new Date(mockNow.getTime() - 9 * 24 * HOUR),
    deferCount: 12,
    error: "gave up: handler kept timing out",
  },
  {
    id: "wh-retrying",
    eventType: "refund.processed",
    receivedAt: new Date(mockNow.getTime() - 3 * HOUR),
    deferCount: 2,
    error: "timeout",
  },
]);
const mockParked = vi.hoisted(() => [
  {
    gatewayPaymentId: "pay_Parked0000001",
    gatewayOrderId: "order_Parked0001",
    paymentId: null,
    reason: "NO_MATCHING_ORDER",
    currency: "INR",
    amountMinor: 50_000,
    refundedMinor: 0,
    status: "OPEN",
    claimAmountMinor: null,
    claimedAt: null,
    createdAt: new Date(mockNow.getTime() - 2 * HOUR),
    refunds: [],
  },
]);
const mockEmpty = vi.hoisted(() => () => ({
  findMany: vi.fn(async () => []),
  count: vi.fn(async () => 0),
}));
/** A captured top-up the wallet never received. */
const mockTopUp = {
  id: "topup-1",
  clientIdempotencyKey: "we_5f3a",
  gatewayOrderId: "order_TopUp000001",
  gatewayPaymentId: "pay_TopUp00000001",
  amountPaise: 500_000,
  status: "PENDING",
  capturedAt: new Date(mockNow.getTime() - 3 * HOUR),
  createdAt: new Date(mockNow.getTime() - 4 * HOUR),
  billingAccount: {
    ownerOrgId: "org-1",
    organization: { name: "Acme Learning" },
  },
};
const mockFull = vi.hoisted(
  () =>
    (topUps: Array<Record<string, unknown>> = []) => ({
      payment: mockEmpty(),
      expertPayout: mockEmpty(),
      organizationPayout: mockEmpty(),
      organizationInvoice: mockEmpty(),
      dispute: {
        findMany: mockRows(mockDisputes, "dueAt"),
        count: vi.fn(async () => 2),
      },
      webhookEvent: {
        findMany: mockRows(mockWebhooks, "receivedAt"),
        count: vi.fn(async () => 2),
      },
      emailOutbox: {
        findMany: mockRows(mockEmails, "updatedAt"),
        count: vi.fn(async () => 60),
      },
      notificationOutbox: mockEmpty(),
      parkedCapture: {
        findMany: mockRows(mockParked, "createdAt"),
        count: vi.fn(async () => 1),
      },
      walletTopUp: {
        findMany: mockRows(topUps, "capturedAt"),
        count: vi.fn(async () => topUps.length),
      },
    }),
);
const mockNothing = vi.hoisted(() => () => ({
  payment: mockEmpty(),
  expertPayout: mockEmpty(),
  organizationPayout: mockEmpty(),
  organizationInvoice: mockEmpty(),
  dispute: mockEmpty(),
  webhookEvent: mockEmpty(),
  emailOutbox: mockEmpty(),
  notificationOutbox: mockEmpty(),
  parkedCapture: mockEmpty(),
  walletTopUp: mockEmpty(),
}));
let mockDb: ReturnType<typeof mockFull> | ReturnType<typeof mockNothing> =
  vi.hoisted(() => mockFull());
// The refunded-live-bookings selection, empty here.
const mockQueryRaw = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return { ...mockDb, $queryRaw: mockQueryRaw };
  },
}));

// A URL store that re-renders on writes, standing in for the App Router's
// sync of `history.replaceState` into `useSearchParams`.
const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/system-jobs",
  useSearchParams: () => {
    const search = React.useSyncExternalStore(
      urlStore.subscribe,
      urlStore.snapshot,
    );
    return React.useMemo(() => new URLSearchParams(search), [search]);
  },
}));
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    listeners.forEach((listener) => listener());
  },
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
const mockFetchWithReauth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (...a: unknown[]) => mockFetchWithReauth(...a),
}));

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { SystemBacklog } from "@/components/dashboard/backoffice/system-health/SystemBacklog";
import {
  BACKLOG_PAGE_SIZE,
  isAttentionQueueKey,
  readNeedsAttention,
} from "@/lib/backoffice/needs-attention";
import { uncreditedTopUpWhere } from "@/lib/backoffice/queue-predicates";
import { typedConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { parkedCaptureRefundBody } from "@/lib/payments/operations/parked-capture-refund";
import { systemBacklogSchema } from "@/schemas/backoffice/system-backlog";
import {
  EMAIL_REPLAY_EXPLANATIONS,
  EMAIL_REPLAY_MAX,
} from "@/lib/email/replay-policy";

/** What `GET /api/admin/system-jobs/backlog` answers for a URL, from the reader itself. */
async function backlogBody(url: string) {
  const params = new URL(url, "http://localhost").searchParams;
  const queue = params.get("queue") ?? "";
  const pages = isAttentionQueueKey(queue)
    ? { [queue]: Number(params.get("page") ?? "1") }
    : {};
  return {
    queues: await readNeedsAttention(mockNow, pages),
    pageSize: BACKLOG_PAGE_SIZE,
  };
}

function renderBacklog() {
  global.fetch = vi.fn(async function (input: RequestInfo | URL) {
    return {
      ok: true,
      json: async () => backlogBody(String(input)),
    };
  }) as unknown as typeof fetch;
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={{
          tree: "admin",
          basePath: "/dashboard/admin",
          role: "ADMIN",
          audience: "ADMIN",
        }}
        viewerId="admin-1"
      >
        <SystemBacklog />
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

const requested = () =>
  (global.fetch as Mock).mock.calls.map(([url]) => String(url));

/** The card of one queue, found by the start of its heading. */
const queueCard = async (label: RegExp) => {
  const section = (await screen.findByRole("heading", { name: label })).closest(
    "section",
  );
  if (!section) throw new Error(`no section for ${label}`);
  return within(section);
};

const statements = () =>
  Object.values(mockDb).reduce(
    (n, m) => n + m.findMany.mock.calls.length + m.count.mock.calls.length,
    mockQueryRaw.mock.calls.length,
  );

beforeAll(() => {
  // Radix Checkbox measures itself with this; jsdom has none.
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // The confirm dialog picks its layout from a media query; jsdom has none.
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  vi.clearAllMocks();
  mockDb = mockFull();
  window.history.replaceState(null, "", "/dashboard/admin/system-jobs");
});
afterEach(cleanup);

/** The emails queue's table rows by email id, and the tick box of each. */
async function emailRows() {
  const card = await queueCard(/^Emails that failed or are overdue/);
  const table = within(card.getByRole("table"));
  const rowOf = (id: string) => {
    const row = table.getByText(id).closest("tr");
    if (!row) throw new Error(`no row for ${id}`);
    return within(row);
  };
  return {
    card,
    table,
    rowOf,
    tick: (id: string) =>
      fireEvent.click(rowOf(id).getByRole("checkbox", { name: "Select row" })),
  };
}

/** Types the reason in the open confirmation and presses Replay. */
function confirmReplay(reason: string) {
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: reason },
  });
  fireEvent.click(dialog.getByRole("button", { name: "Replay" }));
  return dialog;
}

describe("the reader", () => {
  it("reads each queue oldest first, one page at a time, with one statement for a queue that fits its first page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const queues = await readNeedsAttention(mockNow);
    expect(warn).not.toHaveBeenCalled();
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails).toMatchObject({ total: 60, page: 1 });
    expect(emails?.rows.map((e) => e.id)).toEqual(
      mockEmails.slice(0, 25).map((e) => e.id),
    );
    // Thirteen tables read once each, and one count for the queue that overflows its page.
    expect(statements()).toBe(14);
    // Two queues under one page are their own totals.
    expect(queues.find((q) => q.key === "disputesDue")?.items?.total).toBe(2);
  });

  it("reads the named page of the named queue and leaves the others on their first", async () => {
    const queues = await readNeedsAttention(mockNow, { emailRetries: 3 });
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails).toMatchObject({ total: 60, page: 3 });
    expect(emails?.rows.map((e) => e.id)).toEqual(
      mockEmails.slice(50).map((e) => e.id),
    );
    expect(queues.find((q) => q.key === "disputesDue")?.items?.page).toBe(1);
  });

  it("reads a page past the end of a queue as its last page", async () => {
    const queues = await readNeedsAttention(mockNow, { emailRetries: 9 });
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails).toMatchObject({ total: 60, page: 3 });
    expect(emails?.rows).toHaveLength(10);
  });

  it("offers a requeue only for an event the retries gave up on, and a retry only for an email its route would take", async () => {
    const queues = await readNeedsAttention(mockNow);
    const webhooks = queues.find((q) => q.key === "webhookEvents")?.items;
    expect(webhooks?.rows.map((w) => [w.id, w.action])).toEqual([
      ["wh-gave-up", { kind: "webhookRequeue", webhookEventId: "wh-gave-up" }],
      ["wh-retrying", undefined],
    ]);
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails?.rows[0].action).toEqual({
      kind: "emailRetry",
      emailId: "e00",
    });
    expect(emails?.rows[0].state).toBe(
      "Booking email to learner@example.com, gave up",
    );
  });

  it("names a failed email's type in words, never as the stored value", async () => {
    const queues = await readNeedsAttention(mockNow);
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    expect(emails?.rows[2].state).toBe(
      "Appointment rescheduled email to learner@example.com, gave up",
    );
    expect(JSON.stringify(emails?.rows)).not.toMatch(
      /APPOINTMENT_RESCHEDULED|DEAD_LETTER/,
    );
  });

  it("says why an email that gave up cannot be sent again, offers it no action and links nowhere on Compliance", async () => {
    const queues = await readNeedsAttention(mockNow);
    const emails = queues.find((q) => q.key === "emailRetries")?.items;
    const credential = emails?.rows[1];
    expect(credential?.action).toBeUndefined();
    expect(credential?.note).toBe(EMAIL_REPLAY_EXPLANATIONS.credential);
    // An email the route would take needs no explanation.
    expect(emails?.rows[0].note).toBeUndefined();
    for (const row of emails?.rows ?? []) {
      expect(row.links).toEqual([
        { label: "All jobs", path: "system-jobs?tab=jobs" },
      ]);
    }
  });

  it("lists a captured top-up the wallet never received, by the shared predicate, with its organisation, amount and order", async () => {
    const db = mockFull([mockTopUp]);
    mockDb = db;
    const queues = await readNeedsAttention(mockNow);
    const queue = queues.find((q) => q.key === "uncreditedTopUps");
    expect(queue).toMatchObject({
      label: "Top-ups captured but never credited",
      deadline: false,
    });
    expect(queue?.runbookUrl).toMatch(
      /#2-a-wallet-top-up-was-paid-but-not-credited$/,
    );
    expect(queue?.items).toEqual({
      total: 1,
      page: 1,
      rows: [
        {
          id: "pay_TopUp00000001",
          state: "Acme Learning: ₹5,000.00 authorised, pending",
          ageMs: 3 * HOUR,
          attempts: null,
          lastError: "Top-up we_5f3a, order order_TopUp000001",
          links: [{ label: "Organisation", path: "organizations/org-1" }],
        },
      ],
    });
    expect(db.walletTopUp.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: uncreditedTopUpWhere(mockNow),
        orderBy: [{ capturedAt: "asc" }, { id: "asc" }],
      }),
    );
  });

  it("says what to do for every queue in one phrase, with no internal vocabulary", async () => {
    const queues = await readNeedsAttention(mockNow);
    expect(queues).toHaveLength(12);
    for (const queue of queues) {
      expect(queue.todo.length).toBeGreaterThan(0);
      expect(queue.todo.length).toBeLessThan(90);
      expect(`${queue.label} ${queue.todo}`).not.toMatch(
        /sweep|door|ladder|healer|bucket|outbox|lease|dead.?letter|novu|stream|cron/i,
      );
    }
  });
});

describe("the tab", () => {
  it("shows only the queues that hold work, each with its count and what to do", async () => {
    renderBacklog();
    await queueCard(/^Emails that failed or are overdue \(60\)/);
    await queueCard(/^Disputes inside their response window \(2\)/);
    await queueCard(/^Gateway webhooks not processed \(2\)/);
    await queueCard(/^Captures no booking or invoice can take \(1\)/);
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(4);
    expect(screen.queryByText(/Refunds the bookings owe/)).toBeNull();
    expect(screen.queryByText("Nothing is stuck.")).toBeNull();
    expect(screen.queryByText(/Listed when/)).toBeNull();
    expect(screen.queryByText(/more in between/)).toBeNull();
    expect(screen.queryByText(/All caught up/)).toBeNull();
    expect(
      screen.getByText("Respond to each dispute before its deadline."),
    ).toBeTruthy();
    // A dispute counts from its deadline.
    expect(screen.getAllByText("overdue by 42 d 0 h").length).toBeGreaterThan(
      0,
    );
    expect(screen.getAllByText("due in 5 h 0 min").length).toBeGreaterThan(0);
  });

  it("pages one queue through the URL and re-reads only with that queue's page", async () => {
    renderBacklog();
    const emails = await queueCard(/^Emails that failed or are overdue/);
    expect(emails.getByText("1–25 of 60")).toBeTruthy();
    expect(emails.getAllByText("e00").length).toBeGreaterThan(0);

    fireEvent.click(emails.getByRole("button", { name: /Next/ }));
    await waitFor(() =>
      expect(window.location.search).toBe("?queue=emailRetries&page=2"),
    );
    const paged = await queueCard(/^Emails that failed or are overdue/);
    await waitFor(() => expect(paged.getByText("26–50 of 60")).toBeTruthy());
    expect(paged.getAllByText("e25").length).toBeGreaterThan(0);
    expect(paged.queryByText("e00")).toBeNull();
    expect(requested()).toEqual([
      "/api/admin/system-jobs/backlog",
      "/api/admin/system-jobs/backlog?queue=emailRetries&page=2",
    ]);
    // A queue under one page has no pager.
    const disputes = await queueCard(/^Disputes inside their response window/);
    expect(
      disputes.queryByRole("navigation", { name: "Pagination" }),
    ).toBeNull();
  });

  it("requeues a gateway event through its audited route, with the reason", async () => {
    mockFetchWithReauth.mockResolvedValue({
      ok: true,
      json: async () => ({ status: "requeued" }),
    });
    renderBacklog();
    const webhooks = await queueCard(/^Gateway webhooks not processed/);
    // Only the event the retries gave up on has the action.
    const buttons = webhooks.getAllByRole("button", { name: "Requeue" });
    fireEvent.click(buttons[0]);
    fireEvent.change(
      screen.getByLabelText("Reason (kept in the activity log)"),
      {
        target: { value: "handler fixed in today's deploy" },
      },
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Requeue",
      }),
    );
    await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
    const [url, init] = mockFetchWithReauth.mock.calls[0];
    expect(url).toBe("/api/admin/webhook-events/wh-gave-up/requeue");
    expect(JSON.parse(init.body)).toEqual({
      reason: "handler fixed in today's deploy",
    });
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({ title: "Event requeued" }),
    );
  });

  it("retries a failed email through the failed-emails route, by id and with the reason", async () => {
    mockFetchWithReauth.mockResolvedValue({
      ok: true,
      json: async () => ({ requeued: 1 }),
    });
    renderBacklog();
    const emails = await queueCard(/^Emails that failed or are overdue/);
    fireEvent.click(emails.getAllByRole("button", { name: "Retry" })[0]);
    fireEvent.change(
      screen.getByLabelText("Reason (kept in the activity log)"),
      {
        target: { value: "mailbox was full, now cleared" },
      },
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Retry" }),
    );
    await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
    const [url, init] = mockFetchWithReauth.mock.calls[0];
    expect(url).toBe("/api/admin/failed-emails");
    expect(JSON.parse(init.body)).toEqual({
      ids: ["e00"],
      reason: "mailbox was full, now cleared",
    });
  });

  it("offers a tick box only on emails the replay route would take, and on no other queue", async () => {
    renderBacklog();
    const { table, rowOf } = await emailRows();
    // 25 rows on the page; the one carrying a credential cannot be ticked.
    expect(table.getAllByRole("checkbox", { name: "Select row" })).toHaveLength(
      24,
    );
    expect(rowOf("e01").queryByRole("checkbox")).toBeNull();
    expect(rowOf("e01").queryByRole("button", { name: "Retry" })).toBeNull();
    expect(
      rowOf("e01").getByText(EMAIL_REPLAY_EXPLANATIONS.credential),
    ).toBeTruthy();

    const webhooks = await queueCard(/^Gateway webhooks not processed/);
    expect(webhooks.queryByRole("checkbox")).toBeNull();
    // Nothing is ticked, so no bar is shown.
    expect(
      screen.queryByRole("button", { name: "Replay selected" }),
    ).toBeNull();
  });

  it("replays the ticked emails in one request, by id and with the reason", async () => {
    mockFetchWithReauth.mockResolvedValue({
      ok: true,
      json: async () => ({ requeued: 2 }),
    });
    renderBacklog();
    const { tick } = await emailRows();
    tick("e00");
    tick("e02");

    expect(screen.getByText("2 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Replay selected" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Send 2 emails again?")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Replay" })).toBeDisabled();
    expect(mockFetchWithReauth).not.toHaveBeenCalled();

    confirmReplay("provider outage is over");

    await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
    const [url, init] = mockFetchWithReauth.mock.calls[0];
    expect(url).toBe("/api/admin/failed-emails");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      ids: ["e00", "e02"],
      reason: "provider outage is over",
    });
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: "2 emails queued to send again",
      }),
    );
    // The selection is spent and the queue is read again.
    await waitFor(() => expect(screen.queryByText("2 selected")).toBeNull());
    expect(requested().length).toBeGreaterThan(1);
  });

  it("ticks every email the route would take from the header box, within what one request takes", async () => {
    renderBacklog();
    const { table } = await emailRows();
    fireEvent.click(table.getByRole("checkbox", { name: "Select all rows" }));

    expect(screen.getByText("24 selected")).toBeTruthy();
    expect(24).toBeLessThanOrEqual(EMAIL_REPLAY_MAX);
  });

  it("says none were sent and unticks the email the route names when it refuses the request", async () => {
    mockFetchWithReauth.mockResolvedValue({
      ok: false,
      json: async () => ({
        error:
          "The recipient's current preferences or suppression prevent this message.",
        code: "EMAIL_RECIPIENT_REFUSED",
        failedEmailId: "e02",
      }),
    });
    renderBacklog();
    const { tick, rowOf } = await emailRows();
    tick("e00");
    tick("e02");
    fireEvent.click(screen.getByRole("button", { name: "Replay selected" }));
    await screen.findByRole("dialog");
    const dialog = confirmReplay("provider outage is over");

    expect(
      await dialog.findByText(
        "None were sent again. The recipient's current preferences or suppression prevent this message. That email (e02) is now unticked; confirm again to send the others.",
      ),
    ).toBeTruthy();
    // The dialog stays open on the one email left.
    expect(dialog.getByText("Send 1 email again?")).toBeTruthy();
    // The page behind an open dialog is hidden from the accessibility tree.
    expect(
      rowOf("e02").getByRole("checkbox", { name: "Select row", hidden: true }),
    ).not.toBeChecked();
    expect(
      rowOf("e00").getByRole("checkbox", { name: "Select row", hidden: true }),
    ).toBeChecked();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("keeps the only ticked email ticked when the route refuses it, so the reason stays on screen", async () => {
    mockFetchWithReauth.mockResolvedValue({
      ok: false,
      json: async () => ({
        error: "Request a fresh verification, reset or invitation message.",
        code: "EMAIL_REPLAY_REFUSED",
        failedEmailId: "e00",
      }),
    });
    renderBacklog();
    const { tick, rowOf } = await emailRows();
    tick("e00");
    fireEvent.click(screen.getByRole("button", { name: "Replay selected" }));
    await screen.findByRole("dialog");
    const dialog = confirmReplay("provider outage is over");

    expect(
      await dialog.findByText(
        "None were sent again. Request a fresh verification, reset or invitation message.",
      ),
    ).toBeTruthy();
    expect(
      rowOf("e00").getByRole("checkbox", { name: "Select row", hidden: true }),
    ).toBeChecked();
  });

  it("keeps Refund to source on a parked capture", async () => {
    renderBacklog();
    const parked = await queueCard(/^Captures no booking or invoice can take/);
    expect(
      parked.getAllByRole("button", { name: "Refund to source" }).length,
    ).toBeGreaterThan(0);
  });

  it.each([
    ["at the typed-confirm amount", { amountMinor: 1_500_000 }],
    ["in another currency", { amountMinor: 5_000, currency: "USD" }],
  ])(
    "asks for the word the refund route requires on a parked capture %s, and sends it",
    async (_case, capture) => {
      mockDb = {
        ...mockFull(),
        parkedCapture: {
          findMany: mockRows([{ ...mockParked[0], ...capture }], "createdAt"),
          count: vi.fn(async () => 1),
        },
      };
      mockFetchWithReauth.mockResolvedValue({
        ok: true,
        json: async () => ({ result: {} }),
      });
      renderBacklog();
      const parked = await queueCard(
        /^Captures no booking or invoice can take/,
      );
      fireEvent.click(
        parked.getAllByRole("button", { name: "Refund to source" })[0],
      );
      const dialog = within(screen.getByRole("dialog"));
      fireEvent.change(
        dialog.getByLabelText("Reason (kept in the activity log)"),
        { target: { value: "no booking behind this capture" } },
      );
      const confirm = dialog.getByRole("button", { name: /^Refund / });
      expect(confirm).toBeDisabled();
      fireEvent.change(dialog.getByLabelText(/to confirm/), {
        target: { value: "REFUND" },
      });
      fireEvent.click(confirm);
      await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
      const sent = z
        .object({ ...parkedCaptureRefundBody, ...typedConfirmShape })
        .parse(JSON.parse(mockFetchWithReauth.mock.calls[0][1].body));
      expect(sent).toMatchObject({
        gatewayPaymentId: mockParked[0].gatewayPaymentId,
        confirm: "REFUND",
      });
    },
  );

  it("keeps every field the reader answers", async () => {
    mockDb = {
      ...mockFull(),
      parkedCapture: {
        findMany: mockRows(
          [{ ...mockParked[0], amountMinor: 1_500_000 }],
          "createdAt",
        ),
        count: vi.fn(async () => 1),
      },
    };
    const body = JSON.parse(
      JSON.stringify(await backlogBody("/api/admin/system-jobs/backlog")),
    );
    expect(systemBacklogSchema.parse(body)).toEqual(body);
  });

  it("shows one line and no queue when nothing is stuck", async () => {
    mockDb = mockNothing();
    renderBacklog();
    expect(
      await screen.findByText("All caught up: 12 queues checked"),
    ).toBeTruthy();
    expect(screen.queryAllByRole("heading", { level: 2 })).toHaveLength(0);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("says a failed load failed, not that nothing is stuck", async () => {
    global.fetch = vi.fn(async function () {
      return {
        ok: false,
        json: async () => ({}),
      };
    }) as unknown as typeof fetch;
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <BackofficeCapabilityProvider
          value={{
            tree: "admin",
            basePath: "/dashboard/admin",
            role: "ADMIN",
            audience: "ADMIN",
          }}
          viewerId="admin-1"
        >
          <SystemBacklog />
        </BackofficeCapabilityProvider>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText("The backlog could not be loaded"),
    ).toBeTruthy();
    expect(screen.queryByText(/All caught up/)).toBeNull();
  });
});
