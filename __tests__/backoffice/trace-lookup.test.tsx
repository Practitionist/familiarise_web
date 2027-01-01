import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen, within } from "@testing-library/react";

/**
 * Trace reads what Find reads: a typed email, phone or id is resolved by the
 * record lookup, an explicit kind and id still name the trace outright, and a
 * source that was not read whole is one warning line.
 */

const mockRequirePage = vi.hoisted(() => vi.fn());
const mockLookup = vi.hoisted(() => vi.fn());
const mockReadTrace = vi.hoisted(() => vi.fn());
const mockReadCandidates = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth-guard", () => ({
  requireBackofficePage: (...args: unknown[]) => mockRequirePage(...args),
}));
vi.mock("@/lib/backoffice/lookup", () => ({
  lookupRecords: (...args: unknown[]) => mockLookup(...args),
}));
vi.mock("@/lib/backoffice/entity-trace", () => ({
  readEntityTrace: (...args: unknown[]) => mockReadTrace(...args),
  readTraceCandidates: (...args: unknown[]) => mockReadCandidates(...args),
}));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);

import TracePage from "@/app/dashboard/(backoffice)/[tree]/trace/page";
import {
  EntityTraceView,
  type EntityTraceViewProps,
} from "@/components/dashboard/backoffice/EntityTraceView";
import { sourceWarnings } from "@/components/dashboard/backoffice/trace/TraceTimeline";
import type {
  EntityTrace,
  TraceSourceReport,
} from "@/lib/backoffice/entity-trace-types";

const cap = {
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  audience: "ADMIN",
};

const trace: EntityTrace = {
  kind: "payment",
  id: "p-1",
  paymentIds: ["p-1"],
  buyerIds: ["user-1"],
  appointmentId: "appt-1",
  userId: "u-1",
  customer: { id: "u-1", name: "Asha K", email: "asha@example.test" },
  sentryHref: null,
  rows: [
    {
      key: "refund:r-1:created",
      at: "2026-11-20T10:00:00.000Z",
      source: "refund",
      status: "Refund created",
      amountPaise: 50_000,
      currency: "INR",
      actor: null,
      detail: null,
      entityId: "r-1",
      sentryHref: null,
    },
  ],
  sources: [],
};

const found = (
  kind: string,
  id: string,
  target?: { kind: string; id: string },
) => ({
  kind,
  id,
  title: `${kind} ${id}`,
  detail: "detail",
  href: `/dashboard/admin/${kind}/${id}`,
  ...(target ? { trace: target } : {}),
});

/** The view the page answered with, as its props. */
async function pageProps(
  searchParams: Record<string, string>,
): Promise<EntityTraceViewProps> {
  const element = (await TracePage({
    params: Promise.resolve({ tree: "admin" }),
    searchParams: Promise.resolve(searchParams),
  })) as React.ReactElement<EntityTraceViewProps>;
  expect(element.type).toBe(EntityTraceView);
  return element.props;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRequirePage.mockResolvedValue({
    session: { user: { id: "admin_1" } },
    cap,
  });
  mockReadTrace.mockResolvedValue(trace);
});

describe("what the page traces", () => {
  it("resolves a typed id with the record lookup and opens the one trace it names", async () => {
    mockLookup.mockResolvedValue([
      found("payment", "p-1", { kind: "payment", id: "p-1" }),
    ]);
    const props = await pageProps({ q: " pay_Abc123 " });
    expect(mockLookup).toHaveBeenCalledWith(cap, "pay_Abc123");
    expect(mockReadTrace).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "payment", id: "p-1" }),
    );
    expect(props).toMatchObject({ mode: "trace", query: "pay_Abc123" });
  });

  it("opens a refund's trace on the payment it came from, once", async () => {
    mockLookup.mockResolvedValue([
      found("refund", "r-1", { kind: "payment", id: "p-1" }),
      found("payment", "p-1", { kind: "payment", id: "p-1" }),
    ]);
    const props = await pageProps({ q: "rfnd_1" });
    expect(props.mode).toBe("trace");
    expect(mockReadTrace).toHaveBeenCalledTimes(1);
  });

  it("lists the records to pick from when the text names several", async () => {
    mockLookup.mockResolvedValue([
      found("person", "u-1", { kind: "user", id: "u-1" }),
      found("person", "u-2", { kind: "user", id: "u-2" }),
      // A record with no trace of its own is not offered.
      found("organization", "o-1"),
    ]);
    const props = await pageProps({ q: "asha" });
    expect(props.mode).toBe("matches");
    expect(props.mode === "matches" && props.matches.map((m) => m.id)).toEqual([
      "u-1",
      "u-2",
    ]);
    expect(mockReadTrace).not.toHaveBeenCalled();
  });

  it("an email opens that person's payments and bookings to pick from", async () => {
    mockLookup.mockResolvedValue([
      found("person", "u-1", { kind: "user", id: "u-1" }),
    ]);
    mockReadCandidates.mockResolvedValue({
      userId: "u-1",
      name: "Asha K",
      payments: [],
      appointments: [],
    });
    const props = await pageProps({ q: "asha@example.test" });
    expect(mockReadCandidates).toHaveBeenCalledWith("u-1");
    expect(props).toMatchObject({ mode: "user", query: "asha@example.test" });
  });

  it("says so when the text names nothing to trace", async () => {
    mockLookup.mockResolvedValue([]);
    expect(await pageProps({ q: "nobody@x.test" })).toEqual({
      mode: "nothing",
      query: "nobody@x.test",
    });
  });

  it("an explicit kind and id still name the trace, with no lookup", async () => {
    const props = await pageProps({ kind: "appointment", id: "appt-1" });
    expect(mockLookup).not.toHaveBeenCalled();
    expect(mockReadTrace).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "appointment", id: "appt-1" }),
    );
    expect(props.mode).toBe("trace");
  });

  it("a refused id fills the box for correction, and an empty page waits for text", async () => {
    expect(await pageProps({ kind: "payment", id: "not an id!" })).toEqual({
      mode: "lookup",
      invalid: true,
      query: "not an id!",
    });
    expect(await pageProps({})).toMatchObject({
      mode: "lookup",
      invalid: false,
    });
    expect(mockLookup).not.toHaveBeenCalled();
  });
});

describe("the source warning", () => {
  const source = (
    name: TraceSourceReport["source"],
    state: Partial<TraceSourceReport> = {},
  ): TraceSourceReport => ({
    source: name,
    rows: 1,
    truncated: false,
    failed: false,
    ...state,
  });

  it("is absent when every source was read whole", () => {
    expect(sourceWarnings([source("payment"), source("ledger")])).toEqual([]);
    render(<EntityTraceView mode="trace" trace={trace} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Sources")).toBeNull();
  });

  it("names a failed source in one line, and a source cut short in another", () => {
    expect(
      sourceWarnings([
        source("ledger", { failed: true }),
        source("refund", { failed: true }),
        source("systemEvent", { truncated: true }),
        source("payment"),
      ]),
    ).toEqual([
      "Ledger and Refund could not be read. Results may be incomplete.",
      "System event has more rows than are shown. The oldest are left out.",
    ]);
    render(
      <EntityTraceView
        mode="trace"
        trace={{ ...trace, sources: [source("ledger", { failed: true })] }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Ledger could not be read. Results may be incomplete.",
    );
    // One line, not a table of every source.
    expect(screen.queryByText("Sources")).toBeNull();
    expect(screen.queryByText("Complete")).toBeNull();
  });
});

describe("the trace view", () => {
  it("shows ids whole with a copy button, in the summary and on each timeline row", () => {
    render(<EntityTraceView mode="trace" trace={trace} />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("r-1")).toBeInTheDocument();
    expect(
      within(table).getAllByRole("button", { name: "Copy ID" }),
    ).toHaveLength(1);
    expect(within(table).getByText("20 Nov 2026, 3:30 pm IST")).toHaveAttribute(
      "title",
      "20 Nov 2026, 10:00 am UTC",
    );
    expect(screen.getByRole("link", { name: "Open payment" })).toHaveAttribute(
      "href",
      "/dashboard/admin/payments/p-1",
    );
    expect(screen.getByRole("link", { name: "Open booking" })).toHaveAttribute(
      "href",
      "/dashboard/admin/appointments/appt-1",
    );
    expect(document.body.textContent).not.toMatch(/sweep|webhook/i);
  });

  it("links each of several matches to its own trace", () => {
    render(
      <EntityTraceView
        mode="matches"
        query="asha"
        matches={[
          {
            kind: "person",
            id: "u-1",
            title: "Asha K",
            detail: "asha@example.test · Learner",
            href: "/dashboard/admin/users/u-1",
            trace: { kind: "user", id: "u-1" },
          },
          {
            kind: "person",
            id: "u-2",
            title: "Asha R",
            detail: "ashar@example.test · Expert",
            href: "/dashboard/admin/users/u-2",
            trace: { kind: "user", id: "u-2" },
          },
        ]}
      />,
    );
    expect(screen.getByLabelText("Record to trace")).toHaveValue("asha");
    const table = screen.getByRole("table");
    expect(within(table).getByRole("link", { name: /Asha R/ })).toHaveAttribute(
      "href",
      "/dashboard/admin/trace?kind=user&id=u-2",
    );
  });
});
