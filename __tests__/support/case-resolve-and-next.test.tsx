/**
 * Solving with a note only asks for the note the customer reads and resolves
 * the case with it. "Skip" and, once solved, "Next case" open the next row of
 * the list the operator came from; with no next row, the inbox with its tab and
 * filters.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/staff/support/c_case-a",
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams("view=mine&priority=HIGH"),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      viewerId: "op-1",
      can: () => false,
    }),
  }),
);
vi.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock(
  "../../components/dashboard/backoffice/support/CaseConversation",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../components/dashboard/backoffice/support/CaseConversation")
    >()),
    // Stands in for the saved-reply menu's "Send + Resolve" item.
    CaseConversation: (props: {
      onSelectReply: (macro: { body: string; thenStatus?: "RESOLVED" }) => void;
    }) => (
      <button
        type="button"
        onClick={() =>
          props.onSelectReply({
            body: "Your refund is on its way.",
            thenStatus: "RESOLVED",
          })
        }
      >
        Send and resolve saved reply
      </button>
    ),
  }),
);
vi.mock("../../components/dashboard/backoffice/support/CaseDetails", () => ({
  CaseDetails: () => null,
}));
vi.mock("../../components/support/resolution/StaffCaseResolution", () => ({
  // The decision's dialog, reduced to its way to solve with a note.
  StaffCaseResolution: (props: {
    decideOpen: boolean;
    onSolveWithNote?: () => void;
  }) =>
    props.decideOpen ? (
      <button type="button" onClick={props.onSolveWithNote}>
        Solve with a note only
      </button>
    ) : null,
}));
vi.mock("../../hooks/use-media-query", () => ({ useMediaQuery: () => false }));
vi.mock("../../components/dashboard/backoffice/support/CasePane", () => ({
  AssignDialog: () => null,
}));
vi.mock("../../components/dashboard/backoffice/support/CaseChatPanel", () => ({
  SupportInChatPill: () => null,
  CaseChatRow: () => null,
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { CaseWorkspace } from "../../components/dashboard/backoffice/support/CaseWorkspace";
import { CASE_TOPICS } from "../../lib/support/case-topic";

const HOUR = 3_600_000;
const UPDATED = "2026-12-09T09:00:00.000Z";

const workspace = (id: string, status = "OPEN") => ({
  key: `c_${id}`,
  kind: "case",
  caseId: id,
  subject: "Charged twice",
  reference: "FAM-2026-000001",
  topic: "payments",
  status,
  priority: "HIGH",
  channel: "HUMAN",
  assignee: { id: "op-1", name: "Ravi" },
  sla: {
    ackBreached: false,
    resolutionBreached: false,
    msToAckDue: 2 * HOUR,
    msToResolutionDue: 60 * HOUR,
  },
  ackDueAt: new Date(Date.now() + 2 * HOUR).toISOString(),
  resolutionDueAt: new Date(Date.now() + 60 * HOUR).toISOString(),
  effectiveResolutionDueAt: new Date(Date.now() + 60 * HOUR).toISOString(),
  reviewDueAt: null,
  createdAt: UPDATED,
  updatedAt: UPDATED,
  person: {
    id: "u-1",
    name: "Asha Rao",
    role: "LEARNER",
    email: "asha@example.com",
    phone: null,
    joinedAt: UPDATED,
  },
  booking: null,
  payment: null,
  organization: null,
  pastCases: [],
  timeline: [],
  attachments: [],
});

const listRow = (id: string) => ({
  key: `c_${id}`,
  kind: "case",
  scope: "platform",
  requester: { id: "u", name: "Someone" },
  subject: "A case",
  reference: null,
  topic: "payments",
  status: "OPEN",
  priority: "HIGH",
  channel: "HUMAN",
  sla: null,
  assignee: null,
  lastActivityAt: UPDATED,
});

const articles = Object.fromEntries(
  CASE_TOPICS.map((topic) => [topic, []]),
) as unknown as React.ComponentProps<typeof CaseWorkspace>["articles"];

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const patches = () =>
  mockFetch.mock.calls.filter(([, init]) => init?.method === "PATCH");

function renderCase(caseId: string, listIds: string[], status = "OPEN") {
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (init?.method === "PATCH") return { ok: true, json: async () => ({}) };
    if (path.endsWith("/operators"))
      return { ok: true, json: async () => ({ operators: [] }) };
    if (path.startsWith("/api/staff/support-inbox?"))
      return {
        ok: true,
        json: async () => ({
          rows: listIds.map(listRow),
          total: listIds.length,
          page: 1,
          pageSize: 25,
          truncated: false,
        }),
      };
    if (init?.method === "POST") return { ok: true, json: async () => ({}) };
    return {
      ok: true,
      json: async () => ({ data: workspace(caseId, status) }),
    };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <CaseWorkspace
        caseKey={`c_${caseId}`}
        articles={articles}
        helpArticles={[]}
      />
    </QueryClientProvider>,
  );
}

/** "Decide and solve", then a note only, then send. */
async function resolveWithNote(note = "We refunded the duplicate charge.") {
  fireEvent.click(screen.getByRole("button", { name: "Decide and solve" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Solve with a note only" }),
  );
  const send = await screen.findByRole("button", { name: "Send and resolve" });
  expect(send).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/Resolution note/), {
    target: { value: note },
  });
  fireEvent.click(send);
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  global.fetch = originalFetch;
});

it("resolves the case and opens the next one in the list it came from", async () => {
  renderCase("case-a", ["case-a", "case-b", "case-c"]);
  const skip = await screen.findByRole("link", { name: "Skip" });
  // The list is read with the tab and filters the URL carries.
  await waitFor(() =>
    expect(skip).toHaveAttribute(
      "href",
      "/dashboard/staff/support/c_case-b?view=mine&priority=HIGH",
    ),
  );
  expect(
    mockFetch.mock.calls.some(
      ([url]) =>
        String(url) === "/api/staff/support-inbox?view=mine&priority=HIGH",
    ),
  ).toBe(true);

  await resolveWithNote();
  await waitFor(() => expect(patches()).toHaveLength(1));
  expect(patches()[0][0]).toBe("/api/support/cases/case-a");
  expect(JSON.parse(String(patches()[0][1].body))).toEqual({
    status: "RESOLVED",
    closingMessage: "We refunded the duplicate charge.",
    expectedUpdatedAt: UPDATED,
  });
  // The page stays on the solved case; moving on is the operator's choice.
  expect(mockPush).not.toHaveBeenCalled();
});

it("skips to the inbox, on the same tab and filters, from the last case", async () => {
  renderCase("case-c", ["case-a", "case-b", "case-c"]);
  const skip = await screen.findByRole("link", { name: "Skip" });
  await waitFor(() =>
    expect(skip).toHaveAttribute(
      "href",
      "/dashboard/staff/support?view=mine&priority=HIGH",
    ),
  );
});

it("offers the next case on a solved one", async () => {
  renderCase("case-a", ["case-a", "case-b"], "RESOLVED");
  const next = await screen.findByRole("link", { name: "Next case" });
  await waitFor(() =>
    expect(next).toHaveAttribute(
      "href",
      "/dashboard/staff/support/c_case-b?view=mine&priority=HIGH",
    ),
  );
});

it("still offers the row after this one once solving drops the case from the list", async () => {
  const ids = ["case-a", "case-b", "case-c"];
  renderCase("case-b", ids);
  const skip = await screen.findByRole("link", { name: "Skip" });
  await waitFor(() => expect(skip.getAttribute("href")).toContain("c_case-c"));

  ids.splice(1, 1);
  await resolveWithNote();
  await waitFor(() =>
    expect(
      mockFetch.mock.calls.filter(([url]) =>
        String(url).startsWith("/api/staff/support-inbox?"),
      ),
    ).toHaveLength(2),
  );
  await new Promise((settle) => setTimeout(settle, 50));
  expect(
    screen.getByRole("link", { name: "Skip" }).getAttribute("href"),
  ).toContain("c_case-c");
});

it("does not move on when the case could not be resolved", async () => {
  renderCase("case-a", ["case-a", "case-b"]);
  await screen.findByRole("link", { name: "Skip" });
  mockFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === "PATCH"
      ? {
          ok: false,
          status: 409,
          json: async () => ({ error: "Changed", code: "CONFLICT" }),
        }
      : { ok: true, json: async () => ({ data: workspace("case-a") }) },
  );
  await resolveWithNote("Refunded the duplicate.");
  await waitFor(() => expect(patches()).toHaveLength(1));
  expect(mockPush).not.toHaveBeenCalled();
  // The note survives the failure, so a retry needs no retyping.
  expect(screen.getByLabelText(/Resolution note/)).toHaveValue(
    "Refunded the duplicate.",
  );
});

it("sends a resolving saved reply's text to the customer on a case already resolved", async () => {
  renderCase("case-a", ["case-a"], "RESOLVED");
  fireEvent.click(
    await screen.findByRole("button", { name: "Send and resolve saved reply" }),
  );
  await waitFor(() =>
    expect(
      mockFetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1),
  );
  const [url, init] = mockFetch.mock.calls.find(
    ([, call]) => call?.method === "POST",
  ) as [string, RequestInit];
  expect(url).toBe("/api/support/cases/case-a/messages");
  expect(JSON.parse(String(init.body))).toMatchObject({
    body: "Your refund is on its way.",
    isInternal: false,
  });
  expect(patches()).toHaveLength(0);
});

it("shows one deadline chip, a copyable reference and email, and no always-on reassignment note", async () => {
  renderCase("case-a", ["case-a"]);
  await screen.findByRole("link", { name: "Skip" });
  expect(screen.getByText("Reply in 2h")).toBeInTheDocument();
  expect(screen.queryByText(/Resolve in/)).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Copy case reference" }),
  ).toBeInTheDocument();
  expect(screen.queryByLabelText(/Note for/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
});
