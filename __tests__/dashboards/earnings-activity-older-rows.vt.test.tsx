/**
 * The Activity list past the newest 200 rows: the counts are the server's, Next
 * fetches the rows after the seed by a (createdAt, id) cursor with none skipped or
 * repeated, and an account that fits in the seed asks for nothing more.
 */
import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  EarningsActivity,
  type EarningsResponse,
} from "@/app/dashboard/consultant/[consultantId]/(features)/earnings/EarningsBuckets";
import { bucketOf } from "@/lib/dashboard/earnings-state";
import { earningsHistoryQuerySchema } from "@/schemas/consultant-earnings";
import { data, earning } from "../fixtures/consultant-earnings-response";

const SEED = 200;
const PAGE = 15;
const uuid = (n: number) =>
  `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

type Row = EarningsResponse["earnings"][number];

/** `available` + `pending` rows, newest first, two to an instant so a cursor on time alone would skip one. */
function account(available: number, pending: number): Row[] {
  const total = available + pending;
  return Array.from({ length: total }, (_, i) =>
    earning(uuid(total - i), i < available ? "READY" : "PENDING", {
      title: `Row ${i + 1}`,
      createdAt: new Date(
        Date.UTC(2026, 8, 18) - Math.floor((i + 1) / 2) * 60_000,
      ).toISOString(),
    }),
  );
}

const payload = (rows: Row[], seed: number): EarningsResponse => ({
  ...data,
  earnings: rows.slice(0, seed),
  payouts: [],
  rowCounts: {
    AVAILABLE: rows.filter((r) => bucketOf(r.status) === "AVAILABLE").length,
    PENDING: rows.filter((r) => bucketOf(r.status) === "PENDING").length,
    PAID_OUT: 0,
    REFUNDED: 0,
  },
  pagination: {
    total: rows.length,
    limit: seed,
    offset: 0,
    hasMore: rows.length > seed,
  },
});

/** The history route over `rows`: it accepts only what the route's own schema accepts. */
function historyRoute(rows: Row[], failures = 0, pageSize = 100) {
  let left = failures;
  const fetchMock = vi.fn(async (input: string) => {
    if (left > 0) {
      left -= 1;
      return { ok: false, status: 500, json: async () => ({}) };
    }
    const url = new URL(input, "http://test");
    expect(url.pathname).toBe("/api/consultant/earnings/history");
    const query = earningsHistoryQuerySchema.parse(
      Object.fromEntries(url.searchParams),
    );
    const older = rows.filter((r) => {
      const at = new Date(r.createdAt).getTime();
      const cursor = query.createdAt.getTime();
      return (
        bucketOf(r.status) === query.bucket &&
        (at < cursor || (at === cursor && r.id < query.id))
      );
    });
    const page = older.slice(0, Math.min(query.limit, pageSize));
    const last = page.at(-1);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        rows: page,
        nextCursor:
          older.length > page.length && last
            ? { createdAt: last.createdAt, id: last.id }
            : null,
      }),
    };
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function show(rows: Row[], isOwnDashboard = true, seed = SEED) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <EarningsActivity
        consultantId="cp_1"
        data={payload(rows, seed)}
        isOwnDashboard={isOwnDashboard}
        now={new Date("2026-09-20T09:12:00Z")}
      />
    </QueryClientProvider>,
  );
}

const titles = () =>
  screen.queryAllByText(/^Row \d+$/).map((el) => el.textContent);
// By text: a role query walks the whole list on every page turned.
const next = () => screen.getByText("Next");

it("counts every row and reaches each one once, past the seed and across fetched pages", async () => {
  // The seed and each fetched page end between two rows of one instant.
  const rows = account(70, 5);
  const fetchMock = historyRoute(rows, 0, 24);
  show(rows, true, 20);

  expect(screen.getByRole("button", { name: /^Available/ })).toHaveTextContent(
    "Available70",
  );
  expect(screen.getByText("Page 1 of 5")).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(screen.queryByText(/Showing your latest/)).not.toBeInTheDocument();

  const seen = titles();
  for (let page = 2; page <= 5; page += 1) {
    fireEvent.click(next());
    const size = Math.min(PAGE, 70 - (page - 1) * PAGE);
    await waitFor(() => expect(titles()).toHaveLength(size));
    seen.push(...titles());
  }
  expect(seen).toEqual(rows.slice(0, 70).map((r) => r.title));
  expect(next()).toBeDisabled();
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("a bucket with no row in the seed still lists its older rows", async () => {
  const rows = account(230, 20);
  historyRoute(rows);
  show(rows);

  fireEvent.click(screen.getByRole("button", { name: /^Pending/ }));

  await waitFor(() => expect(titles()).toHaveLength(PAGE));
  expect(titles()[0]).toBe("Row 231");
  expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
});

it("older rows that left the bucket go when the earnings read refreshes", async () => {
  // Every Available row is past the seed; a payout then takes them all.
  const pending = Array.from({ length: 20 }, (_, i) =>
    earning(uuid(100 - i), "PENDING", {
      title: `Row ${i + 1}`,
      createdAt: new Date(Date.UTC(2026, 8, 18) - i * 60_000).toISOString(),
    }),
  );
  const older = (status: Row["status"]) =>
    Array.from({ length: 5 }, (_, i) =>
      earning(uuid(50 - i), status, {
        title: `Row ${i + 21}`,
        createdAt: new Date(Date.UTC(2026, 8, 17) - i * 60_000).toISOString(),
      }),
    );
  const before = [...pending, ...older("READY")];
  historyRoute(before);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const list = (rows: Row[]) => (
    <QueryClientProvider client={client}>
      <EarningsActivity
        consultantId="cp_1"
        data={payload(rows, 20)}
        isOwnDashboard
        now={new Date("2026-09-20T09:12:00Z")}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(list(before));
  await waitFor(() => expect(titles()).toHaveLength(5));

  rerender(list([...pending, ...older("PAID")]));

  expect(titles()).toEqual([]);
  expect(screen.getByRole("button", { name: /^Available/ })).toHaveTextContent(
    "Available0",
  );
});

it("a failed fetch says so and Try again loads the page", async () => {
  const rows = account(230, 0);
  const fetchMock = historyRoute(rows, 1);
  show(rows);
  for (let page = 2; page <= 14; page += 1) fireEvent.click(next());

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't load older earnings",
  );
  expect(next()).toBeDisabled();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
  await waitFor(() => expect(titles()).toHaveLength(PAGE));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("an account that fits in the seed makes no request", () => {
  const rows = account(200, 0);
  const fetchMock = historyRoute(rows);
  show(rows);
  for (let page = 2; page <= 14; page += 1) fireEvent.click(next());

  expect(titles()).toHaveLength(5);
  expect(next()).toBeDisabled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("a viewer who is not the owner keeps the loaded rows, their count and the cap line", () => {
  const rows = account(230, 0);
  const fetchMock = historyRoute(rows);
  show(rows, false);
  for (let page = 2; page <= 14; page += 1) fireEvent.click(next());

  expect(screen.getByText("Page 14 of 14")).toBeInTheDocument();
  expect(next()).toBeDisabled();
  expect(
    screen.getByText("Showing your latest 200 earnings."),
  ).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
});
