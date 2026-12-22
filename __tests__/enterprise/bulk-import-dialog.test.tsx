import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { BulkImportDialog } from "@/app/dashboard/organization/[orgId]/members/BulkImportDialog";
import {
  BulkImportRequestSchema,
  type BulkImportResponse,
} from "@/schemas/organizations";

// Desktop layout: the modal and the table render as dialog and table.
jest.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
const fetchMock = jest.fn();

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
  render(
    <QueryClientProvider client={client}>
      <BulkImportDialog orgId="org-1" />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /bulk import/i }));
  fireEvent.change(screen.getByLabelText("People"), {
    target: { value: people },
  });
  fireEvent.click(screen.getByRole("button", { name: "Import" }));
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
});
