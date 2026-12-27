/**
 * A report's own page: the reported content beside one decision. There is one
 * reason field, five actions at most, a suspension length only once Suspend is
 * picked, and a decision can go straight on to the next open report of the
 * list the operator came from.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/moderation/reports/x",
  useRouter: () => ({ push: mockPush, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
let mockAdmin = vi.hoisted(() => true);
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: (surface: string) => mockAdmin || surface !== "users.moderate",
    }),
  }),
);
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { AccountActionDialog } from "../../components/dashboard/backoffice/AccountActionDialog";
import { ReportDecision } from "../../components/dashboard/backoffice/moderation/ReportDecision";
import { refuseNextWriteAsStale } from "../fixtures/stale-sign-in";
import {
  NEXT_REPORT_ID,
  REPORT_ID,
  detailBody,
  listReport,
  ok,
  reportsPage,
} from "../fixtures/moderation-reports";

// jsdom has no ResizeObserver; the Radix radio group only needs it to exist.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const originalFetch = global.fetch;
const mockFetch = vi.fn();

/** Every write the page made: its method, path and parsed body. */
const writes = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method)
    .map(([url, init]) => ({
      method: init.method as string,
      url: String(url),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    }));

function renderReport({
  detail = detailBody(),
  list = [listReport()],
  search = "",
  answer = {},
  impact = { booked: 1, hosted: 2 },
}: {
  detail?: unknown;
  list?: unknown[];
  search?: string;
  /** The decision route's answer. */
  answer?: unknown;
  /** The live bookings the account has. */
  impact?: { booked: number; hosted: number };
} = {}) {
  mockSearch = search;
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) return ok(answer);
    if (String(url).endsWith("/cancel-impact")) return ok(impact);
    if (String(url).startsWith("/api/staff/moderation/reports?")) {
      return ok(reportsPage(list));
    }
    return ok(detail);
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ReportDecision reportId={REPORT_ID} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockAdmin = true;
});
afterEach(() => {
  global.fetch = originalFetch;
});

const decision = () => screen.getByRole("radiogroup", { name: "Decision" });
const choose = (name: RegExp) =>
  fireEvent.click(within(decision()).getByRole("radio", { name }));
const reasonField = () => screen.getByRole("textbox", { name: "Why" });
const typeCancel = (dialog: HTMLElement) =>
  fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
    target: { value: "CANCEL" },
  });
const button = (name: string) => screen.getByRole("button", { name });

it("shows the reported content with one reason field and five actions for an admin", async () => {
  renderReport();
  await screen.findByRole("heading", { name: "Review of Asha Rao · 1★" });
  expect(screen.getAllByRole("textbox")).toEqual([reasonField()]);
  expect(within(decision()).getAllByRole("radio")).toHaveLength(5);
  for (const action of [
    /^Nothing wrong/,
    /^Warn the author/,
    /^Take it down/,
    /^Leave it up/,
    /^Suspend or ban the author/,
  ]) {
    expect(
      within(decision()).getByRole("radio", { name: action }),
    ).toBeInTheDocument();
  }
  // No separate note, no suspension length yet, and no legal paragraph.
  expect(screen.queryByLabelText(/Moderation note/i)).toBeNull();
  expect(screen.queryByText(/Suspension length/)).toBeNull();
  expect(screen.queryByText(/no automated\s+decision/i)).toBeNull();
  expect(screen.getAllByText("Never turned up").length).toBeGreaterThan(0);
  expect(button("Decide and open the next")).toBeDisabled();
});

it("offers staff only the decisions the server lets them take", async () => {
  mockAdmin = false;
  renderReport({ detail: detailBody({}, false) });
  await screen.findByRole("radiogroup", { name: "Decision" });
  expect(within(decision()).getAllByRole("radio")).toHaveLength(3);
  expect(
    within(decision()).queryByRole("radio", {
      name: /^Suspend or ban the author/,
    }),
  ).toBeNull();
  // Removing a public review needs the same grant as banning.
  expect(
    within(decision()).queryByRole("radio", { name: /^Take it down/ }),
  ).toBeNull();
});

it("requires the reason for everything except Dismiss, and sends the one reason as the note too", async () => {
  renderReport();
  await screen.findByRole("radiogroup", { name: "Decision" });
  choose(/^Warn the author/);
  expect(button("Decide")).toBeDisabled();
  fireEvent.change(reasonField(), { target: { value: "ok" } });
  expect(button("Decide")).toBeDisabled();
  fireEvent.change(reasonField(), {
    target: { value: "Insulted the expert in the review" },
  });
  fireEvent.click(button("Decide"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "POST",
    url: `/api/staff/moderation/reports/${REPORT_ID}/action`,
    body: {
      actionType: "WARNING_ISSUED",
      notes: "Insulted the expert in the review",
      reason: "Insulted the expert in the review",
    },
  });
  // Plain Decide stays on the report.
  expect(mockPush).not.toHaveBeenCalled();
});

it("dismisses with the reason left empty, and a preset chip fills the reason", async () => {
  renderReport();
  await screen.findByRole("radiogroup", { name: "Decision" });
  choose(/^Nothing wrong/);
  expect(button("Decide")).toBeEnabled();
  fireEvent.click(button("Spam or unverified claim"));
  expect(reasonField()).toHaveValue("Spam or unverified claim");
  fireEvent.change(reasonField(), { target: { value: "" } });
  fireEvent.click(button("Decide"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0].body).toEqual({
    actionType: "NO_ACTION",
    notes: "No policy violation found",
    reason: "No policy violation found",
  });
});

it("asks for the suspension length only after Suspend is chosen, and sends it with the decision", async () => {
  renderReport();
  await screen.findByRole("radiogroup", { name: "Decision" });
  choose(/^Suspend or ban the author/);
  fireEvent.change(reasonField(), {
    target: { value: "Third abusive review this month" },
  });
  fireEvent.click(button("Decide"));

  const dialog = await screen.findByRole("dialog");
  expect(writes()).toHaveLength(0);
  expect(within(dialog).queryByText(/Suspension length/)).toBeNull();
  expect(within(dialog).queryByRole("spinbutton")).toBeNull();
  // The reason was given once, on the report; the dialog does not ask again.
  expect(within(dialog).queryByLabelText("Reason")).toBeNull();
  expect(
    await within(dialog).findByText(
      /cancels 3 upcoming bookings: 1 they booked and 2 they host.* with an open dispute, is left for a person to decide/,
    ),
  ).toBeInTheDocument();
  // A seat they booked ends for them alone; only what they host ends for everyone.
  expect(dialog).toHaveTextContent(
    "In a class or webinar they booked, only their own seat ends. What they host is cancelled for everyone in it.",
  );
  expect(
    within(dialog).getByText("Third abusive review this month"),
  ).toBeInTheDocument();

  fireEvent.click(within(dialog).getByRole("radio", { name: /^Ban/ }));
  expect(within(dialog).queryByText(/Suspension length/)).toBeNull();
  fireEvent.click(within(dialog).getByRole("radio", { name: /^Suspend/ }));
  expect(within(dialog).getByRole("spinbutton")).toHaveValue(7);
  typeCancel(dialog);
  const suspend = within(dialog).getByRole("button", {
    name: "Suspend account",
  });
  expect(suspend).toBeEnabled();
  // The word confirms one length; another length needs it again.
  fireEvent.click(within(dialog).getByRole("button", { name: "30 days" }));
  expect(suspend).toBeDisabled();
  typeCancel(dialog);
  fireEvent.click(suspend);

  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0].body).toEqual({
    actionType: "USER_SUSPENDED",
    notes: "Third abusive review this month",
    reason: "Third abusive review this month",
    suspensionDays: 30,
    confirm: "CANCEL",
  });
});

it("a ban of an account with no bookings says so, still asks for CANCEL, and sends no suspension length", async () => {
  renderReport({ impact: { booked: 0, hosted: 0 } });
  await screen.findByRole("radiogroup", { name: "Decision" });
  choose(/^Suspend or ban the author/);
  fireEvent.change(reasonField(), {
    target: { value: "Threatened the expert" },
  });
  fireEvent.click(button("Decide"));
  const dialog = await screen.findByRole("dialog");
  expect(
    await within(dialog).findByText(/no upcoming bookings of their own/),
  ).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("radio", { name: /^Ban/ }));
  const ban = within(dialog).getByRole("button", { name: "Ban account" });
  expect(ban).toBeDisabled();
  typeCancel(dialog);
  fireEvent.click(ban);
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0].body).toEqual({
    actionType: "USER_BANNED",
    notes: "Threatened the expert",
    reason: "Threatened the expert",
    confirm: "CANCEL",
  });
});

it("Deciding and opening the next opens the next open report of the list the operator came from", async () => {
  renderReport({
    search: "type=REVIEW",
    list: [
      listReport(),
      listReport({
        id: "0193a1b2-0000-7000-8000-000000000009",
        status: "DISMISSED",
      }),
      listReport({ id: NEXT_REPORT_ID }),
    ],
  });
  await screen.findByRole("radiogroup", { name: "Decision" });
  expect(
    mockFetch.mock.calls.some(([url]) =>
      String(url).includes(
        "/api/staff/moderation/reports?status=PENDING&page=1&limit=20&type=REVIEW",
      ),
    ),
  ).toBe(true);
  choose(/^Nothing wrong/);
  fireEvent.click(button("Decide and open the next"));
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(
      `/dashboard/admin/moderation/reports/${NEXT_REPORT_ID}?type=REVIEW`,
    ),
  );
  expect(writes()[0].body.actionType).toBe("NO_ACTION");
});

it("Deciding and opening the next returns to the Reports tab when no open report is left", async () => {
  renderReport({ search: "type=REVIEW", list: [listReport()] });
  await screen.findByRole("radiogroup", { name: "Decision" });
  // The breadcrumb names the sidebar item and keeps the list's filters.
  expect(
    screen.getByRole("link", { name: "Reported content" }),
  ).toHaveAttribute("href", "/dashboard/admin/moderation?type=REVIEW");
  choose(/^Nothing wrong/);
  fireEvent.click(button("Decide and open the next"));
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(
      "/dashboard/admin/moderation?type=REVIEW",
    ),
  );
});

it("stays on the report and says so when the decision did not reach chat", async () => {
  renderReport({
    list: [listReport(), listReport({ id: NEXT_REPORT_ID })],
    answer: { sideEffects: { stream: "failed" } },
  });
  await screen.findByRole("radiogroup", { name: "Decision" });
  choose(/^Warn the author/);
  fireEvent.change(reasonField(), { target: { value: "Abusive language" } });
  fireEvent.click(button("Decide and open the next"));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Decision recorded, enforcement incomplete",
      }),
    ),
  );
  expect(mockPush).not.toHaveBeenCalled();
});

it("shows the reported review's author to staff, its earlier actions, and no decision once resolved", async () => {
  renderReport({
    detail: detailBody({
      status: "DISMISSED",
      resolvedAt: "2026-12-02T06:00:00.000Z",
      actions: [
        {
          id: "act-1",
          actionType: "NO_ACTION",
          notes: "No policy violation found",
          createdAt: "2026-12-02T06:00:00.000Z",
          sideEffects: null,
          takenBy: { id: "op-1", name: "Ravi", email: "ravi@example.com" },
        },
      ],
    }),
  });
  await screen.findByText(/This report is resolved/);
  expect(screen.queryByRole("radiogroup", { name: "Decision" })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Anonymous to the public")).toBeInTheDocument();
  expect(screen.queryByText("lp-1")).toBeNull();
  expect(
    screen.getByText("Earlier actions on this review"),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/Review excluded from rating by Meera.*Unverified claim/),
  ).toBeInTheDocument();
  expect(screen.getByText(/No action by Ravi/)).toBeInTheDocument();
});

it("takes a reported review down from a resolved report through the review removal route", async () => {
  renderReport({
    detail: detailBody({
      status: "DISMISSED",
      resolvedAt: "2026-12-02T06:00:00.000Z",
    }),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Remove review" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Review is of another expert" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Remove review" }),
  );
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "DELETE",
    url: "/api/staff/moderation/reviews/rev-1",
    // The report's id, so the author's notice names this report's ground.
    body: {
      reason: "Review is of another expert",
      reportId: "0193a1b2-0000-7000-8000-000000000001",
    },
  });
});

it("offers staff no way to take a review down", async () => {
  mockAdmin = false;
  renderReport({
    detail: detailBody(
      { status: "DISMISSED", resolvedAt: "2026-12-02T06:00:00.000Z" },
      false,
    ),
  });
  await screen.findByText(/This report is resolved/);
  expect(screen.queryByRole("button", { name: "Remove review" })).toBeNull();
});

it("a ban with an old sign-in asks to sign in once, then sends the same typed ban again without asking for the word", async () => {
  renderReport();
  await screen.findByRole("radiogroup", { name: "Decision" });
  const { signIn, writes: sent } = refuseNextWriteAsStale();
  choose(/^Suspend or ban the author/);
  fireEvent.change(reasonField(), {
    target: { value: "Threatened the expert" },
  });
  fireEvent.click(button("Decide"));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("radio", { name: /^Ban/ }));
  typeCancel(dialog);
  fireEvent.click(within(dialog).getByRole("button", { name: "Ban account" }));

  await waitFor(() => expect(sent).toHaveLength(2));
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(sent[0]).toMatchObject({
    actionType: "USER_BANNED",
    confirm: "CANCEL",
  });
  expect(sent[1]).toEqual(sent[0]);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

describe("AccountActionDialog on its own", () => {
  const renderDialog = (canBan: boolean, onConfirm = vi.fn()) => {
    mockFetch.mockResolvedValue(ok({ booked: 0, hosted: 0 }));
    global.fetch = mockFetch as unknown as typeof fetch;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AccountActionDialog
          open
          onOpenChange={vi.fn()}
          userId="u-1"
          accountName="Kiran Shah"
          canBan={canBan}
          onConfirm={onConfirm}
        />
      </QueryClientProvider>,
    );
    return onConfirm;
  };

  it("offers Ban only to a viewer who may ban", () => {
    renderDialog(false);
    expect(screen.getByRole("radio", { name: /^Suspend/ })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /^Ban/ })).toBeNull();
  });

  it("asks for its own reason when the caller gives none, and for a whole number of days", async () => {
    const onConfirm = renderDialog(true);
    const confirm = () =>
      screen.getByRole("button", { name: /account|Confirm/ });
    expect(confirm()).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: /^Suspend/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), {
      target: { value: "Repeated no-shows" },
    });
    fireEvent.change(screen.getByRole("spinbutton"), {
      target: { value: "7.5" },
    });
    expect(confirm()).toBeDisabled();
    fireEvent.change(screen.getByRole("spinbutton"), {
      target: { value: "90" },
    });
    typeCancel(screen.getByRole("dialog"));
    fireEvent.click(confirm());
    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        { kind: "SUSPEND", days: 90 },
        "Repeated no-shows",
        "CANCEL",
      ),
    );
  });
});
