import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  BulkImportDialog,
  MAX_STALLS,
  STALL_RETRY_MS,
} from "@/app/dashboard/organization/[orgId]/members/BulkImportDialog";
import {
  BulkImportRequestSchema,
  type BulkImportResponse,
} from "@/schemas/organizations";

// Desktop layout: the modal and the table render as dialog and table.
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
const fetchMock = vi.fn();

function answer(body: Partial<BulkImportResponse>) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      invited: body.results?.filter((r) => r.ok).length ?? 0,
      failed: 0,
      results: [],
      notReached: [],
      inFlight: [],
      sendingStop: null,
      dailyLimit: null,
      ...body,
    }),
  };
}
const sent = (email: string) => ({
  email,
  ok: true,
  delivery: "sent" as const,
});
/** What the dialog posted, read with the route's own schema. */
const posted = (call: number) =>
  BulkImportRequestSchema.parse(
    JSON.parse(fetchMock.mock.calls[call][1].body),
  ).entries.map((e) => e.email);

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

function open(people = "a@acme.test, A\nb@acme.test, B\nc@acme.test, C") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <BulkImportDialog orgId="org-1" />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /bulk import/i }));
  fireEvent.change(screen.getByLabelText("People"), {
    target: { value: people },
  });
  fireEvent.click(screen.getByRole("button", { name: "Import" }));
  return view;
}

describe("BulkImportDialog continues a large import", () => {
  it("posts exactly the entries the last request did not reach, until none are left", async () => {
    fetchMock
      .mockResolvedValueOnce(
        answer({
          results: [sent("a@acme.test")],
          notReached: ["b@acme.test", "c@acme.test"],
        }),
      )
      .mockResolvedValueOnce(
        answer({ results: [sent("b@acme.test"), sent("c@acme.test")] }),
      );

    open();

    expect(await screen.findByText(/Invited 3/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(posted(0)).toEqual(["a@acme.test", "b@acme.test", "c@acme.test"]);
    expect(posted(1)).toEqual(["b@acme.test", "c@acme.test"]);
  });

  it("goes on to a person typed with capitals, whom the answer names in lower case", async () => {
    fetchMock
      .mockResolvedValueOnce(
        answer({ results: [sent("a@acme.test")], notReached: ["b@acme.test"] }),
      )
      .mockResolvedValueOnce(answer({ results: [sent("b@acme.test")] }));

    open("A@Acme.test, A\nB@Acme.test, B");

    expect(await screen.findByText(/Invited 2/)).toBeInTheDocument();
    expect(posted(1)).toEqual(["b@acme.test"]);
  });

  it("keeps an entry whose result is not known yet, asks again under the same import, and ends only with its result", async () => {
    fetchMock
      .mockResolvedValueOnce(
        answer({
          results: [sent("a@acme.test")],
          inFlight: ["b@acme.test"],
          notReached: ["c@acme.test"],
        }),
      )
      .mockResolvedValueOnce(
        answer({
          results: [sent("c@acme.test")],
          inFlight: ["b@acme.test"],
        }),
      )
      .mockResolvedValueOnce(
        answer({ results: [{ ...sent("b@acme.test"), delivery: "sending" }] }),
      );

    open();

    expect(await screen.findByText(/Invited 3/)).toBeInTheDocument();
    expect(posted(1)).toEqual(["b@acme.test", "c@acme.test"]);
    expect(posted(2)).toEqual(["b@acme.test"]);
    const ids = fetchMock.mock.calls.map(
      ([, init]) =>
        BulkImportRequestSchema.parse(JSON.parse(init.body)).importId,
    );
    expect(ids[0]).toEqual(expect.any(String));
    expect(new Set(ids).size).toBe(1);
  });

  it("imports the same people again under the same import after a lost answer", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("The connection was lost."))
      .mockResolvedValueOnce(
        answer({
          results: ["a", "b", "c"].map((n) => sent(`${n}@acme.test`)),
        }),
      );
    open();
    await screen.findByText(/connection was lost/);

    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    expect(await screen.findByText(/Invited 3/)).toBeInTheDocument();
    const [first, second] = fetchMock.mock.calls.map(([, init]) =>
      BulkImportRequestSchema.parse(JSON.parse(init.body)),
    );
    expect(first.importId).toEqual(expect.any(String));
    expect(second).toEqual(first);
  });

  it("stops when sending is stopped and keeps the people it did not reach", async () => {
    fetchMock.mockResolvedValueOnce(
      answer({
        results: [{ email: "a@acme.test", ok: true, delivery: "not_sent" }],
        notReached: ["b@acme.test", "c@acme.test"],
        sendingStop: {
          reason: "DAILY_QUOTA",
          until: "2026-12-22T00:00:00.000Z",
        },
      }),
    );

    open();

    expect(await screen.findByText(/sending is paused/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/2 people not reached yet/i)).toBeInTheDocument();
  });

  it("closing mid-import sends nothing more, and reopening shows who was not reached", async () => {
    let release: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    open();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    release(
      answer({
        results: [sent("a@acme.test")],
        notReached: ["b@acme.test", "c@acme.test"],
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /bulk import/i }));

    expect(
      await screen.findByText(/2 people not reached yet/i),
    ).toBeInTheDocument();
    expect((screen.getByLabelText("People") as HTMLTextAreaElement).value).toBe(
      "b@acme.test, B\nc@acme.test, C",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the box and Import after the people left by a pause are edited", async () => {
    fetchMock
      .mockResolvedValueOnce(
        answer({
          results: [{ email: "a@acme.test", ok: true, delivery: "not_sent" }],
          notReached: ["b@acme.test", "c@acme.test"],
          sendingStop: {
            reason: "DAILY_QUOTA",
            until: "2026-12-22T00:00:00.000Z",
          },
        }),
      )
      .mockResolvedValueOnce(answer({ results: [sent("b@acme.test")] }));
    open();
    await screen.findByText(/sending is paused/i);

    fireEvent.change(screen.getByLabelText("People"), {
      target: { value: "b@acme.test, B" },
    });
    expect(screen.getByText("1 person ready to import.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    expect(await screen.findByText(/Invited 2/)).toBeInTheDocument();
    expect(posted(1)).toEqual(["b@acme.test"]);
  });

  it("posts nothing more once the page has left the dialog", async () => {
    let release: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const { unmount } = open();

    unmount();
    release(
      answer({
        results: [sent("a@acme.test")],
        notReached: ["b@acme.test", "c@acme.test"],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("BulkImportDialog waits for a first entry still being sent", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const stillSending = () =>
    answer({
      inFlight: ["a@acme.test"],
      notReached: ["b@acme.test", "c@acme.test"],
    });
  const settle = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it("asks again after a pause under the same import, and finishes", async () => {
    fetchMock.mockResolvedValueOnce(stillSending()).mockResolvedValueOnce(
      answer({
        results: ["a", "b", "c"].map((n) => sent(`${n}@acme.test`)),
      }),
    );
    open();

    await settle(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await settle(STALL_RETRY_MS);

    expect(screen.getByText(/Invited 3/)).toBeInTheDocument();
    const bodies = fetchMock.mock.calls.map(([, init]) =>
      BulkImportRequestSchema.parse(JSON.parse(init.body)),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
  });

  it("gives up after a few pauses without progress and leaves the rest to Import", async () => {
    fetchMock.mockImplementation(async () => stillSending());
    open();

    await settle(20 * STALL_RETRY_MS);

    expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_STALLS);
    expect(screen.getByText(/3 people not reached yet/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import" })).toBeEnabled();
  });

  it("posts nothing when it is closed during the pause", async () => {
    fetchMock.mockImplementation(async () => stillSending());
    open();
    await settle(1_000);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle(20 * STALL_RETRY_MS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
