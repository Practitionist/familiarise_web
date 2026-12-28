/**
 * Settings › Account while a deletion request is open: the way back is offered
 * before staff start, and a pointer to support after.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));

import {
  KeepAccount,
  useOpenErasureRequest,
} from "@/components/dashboard/account/KeepAccount";

const REQUESTS = "/api/users/me/erasure-requests";
let status = "PENDING";
let refusal: string | null = null;
/** The withdraw door: it settles the request, or refuses with a sentence. */
function withdraw() {
  if (!refusal) status = "WITHDRAWN";
  return {
    ok: !refusal,
    json: async () => (refusal ? { error: refusal, code: "X" } : {}),
  };
}
const send = vi.fn(async (url: string, _init?: RequestInit) =>
  url === REQUESTS
    ? {
        ok: true,
        json: async () => ({
          // What GET answers: every stored column, newest request first.
          data: [
            {
              id: "r-2",
              status,
              requestedAt: "2026-12-20T06:00:00.000Z",
              completedAt: null,
            },
            {
              id: "r-1",
              status: "WITHDRAWN",
              requestedAt: "2026-11-01T06:00:00.000Z",
              completedAt: "2026-11-02T06:00:00.000Z",
            },
          ],
        }),
      }
    : withdraw(),
);
const original = globalThis.fetch;
beforeEach(() => {
  status = "PENDING";
  refusal = null;
  vi.clearAllMocks();
  globalThis.fetch = send as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
});

function Row() {
  const request = useOpenErasureRequest();
  return request ? <KeepAccount request={request} /> : <p>No request</p>;
}
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Row />
    </QueryClientProvider>,
  );

const pressKeep = async () => {
  fireEvent.click(
    await screen.findByRole("button", { name: "Keep my account" }),
  );
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(
    Array.from(dialog.querySelectorAll("button")).find(
      (button) => button.textContent === "Keep my account",
    )!,
  );
};

it("asks once more, withdraws the request and then shows none", async () => {
  open();
  expect(
    await screen.findByText(/You asked us to delete this account on 20 Dec/),
  ).toHaveTextContent("We have not started yet, so you can still keep it.");
  await pressKeep();
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(`${REQUESTS}/withdraw`, {
      method: "POST",
    }),
  );
  expect(await screen.findByText("No request")).toBeTruthy();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Your account stays open" }),
  );
});

it("shows the server's sentence when staff started meanwhile", async () => {
  refusal = "We have already started.";
  open();
  await pressKeep();
  expect(await screen.findByText("We have already started.")).toBeTruthy();
  expect(mockToast).not.toHaveBeenCalled();
});

it("offers no way back once staff have started, only support", async () => {
  status = "IN_PROGRESS";
  open();
  expect(
    await screen.findByRole("link", { name: "Contact support" }),
  ).toHaveAttribute("href", "/support");
  expect(screen.queryByRole("button", { name: "Keep my account" })).toBeNull();
});
