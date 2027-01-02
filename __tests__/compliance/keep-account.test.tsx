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
  EXPECTED_USER_HEADER,
  setExpectedUser,
} from "@/lib/auth/identity-header";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";
import {
  ErasureRequestUnread,
  KeepAccount,
  useOpenErasureRequest,
} from "@/components/dashboard/account/KeepAccount";

const REQUESTS = "/api/users/me/erasure-requests";
let status = "PENDING";
let processAfter: string | null = null;
let refusal: { status: number; error: string } | null = null;
let readable = true;
/** The withdraw door: it settles the request, or refuses with a sentence. */
function withdraw() {
  if (!refusal) status = "WITHDRAWN";
  return {
    ok: !refusal,
    status: refusal?.status ?? 200,
    clone: () => ({ json: async () => ({}) }),
    json: async () => (refusal ? { error: refusal.error, code: "X" } : {}),
  };
}
const send = vi.fn(async (url: string, _init?: RequestInit) =>
  url === REQUESTS
    ? {
        ok: readable,
        json: async () => ({
          // What GET answers: every stored column, newest request first.
          data: [
            {
              id: "r-2",
              status,
              processAfter,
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
  processAfter = null;
  refusal = null;
  readable = true;
  setExpectedUser("u-1");
  vi.clearAllMocks();
  globalThis.fetch = send as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
});

function Row() {
  const { request, retry } = useOpenErasureRequest();
  if (retry) return <ErasureRequestUnread retry={retry} />;
  return request ? <KeepAccount request={request} /> : <p>No request</p>;
}
const open = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <DisplayZoneProvider zone="UTC">
        <Row />
      </DisplayZoneProvider>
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
    expect(send).toHaveBeenCalledWith(
      `${REQUESTS}/withdraw`,
      expect.objectContaining({ method: "POST" }),
    ),
  );
  expect(await screen.findByText("No request")).toBeTruthy();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Your account stays open" }),
  );
});

it("names the account it was opened for, so another tab's sign-in is refused", async () => {
  open();
  await pressKeep();
  await waitFor(() => expect(status).toBe("WITHDRAWN"));
  const init = send.mock.calls.find(([url]) => url !== REQUESTS)![1]!;
  expect(new Headers(init.headers).get(EXPECTED_USER_HEADER)).toBe("u-1");
});

it("says that staff started meanwhile, and shows the request as it stands now", async () => {
  refusal = { status: 409, error: "We have already started." };
  open();
  await screen.findByRole("button", { name: "Keep my account" });
  status = "IN_PROGRESS";
  await pressKeep();
  expect(
    await screen.findByRole("link", { name: "Contact support" }),
  ).toBeTruthy();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ description: "We have already started." }),
  );
});

it("keeps the dialog open with the sentence when the server failed", async () => {
  refusal = { status: 500, error: "Something broke." };
  open();
  await pressKeep();
  expect(await screen.findByText("Something broke.")).toBeTruthy();
  expect(mockToast).not.toHaveBeenCalled();
});

it("does not read a failed load as having no request, and offers another try", async () => {
  readable = false;
  open();
  const again = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByText("No request")).toBeNull();
  readable = true;
  fireEvent.click(again);
  expect(
    await screen.findByRole("button", { name: "Keep my account" }),
  ).toBeTruthy();
});

it("offers no way back once staff have started, only support", async () => {
  status = "IN_PROGRESS";
  open();
  expect(
    await screen.findByRole("link", { name: "Contact support" }),
  ).toHaveAttribute("href", "/support");
  expect(screen.queryByRole("button", { name: "Keep my account" })).toBeNull();
});

it.each([
  [null, /You asked us to delete this account/],
  ["2026-12-27T06:00:00.000Z", /Our support team was asked to delete/],
])("says who opened the request (waits until %s)", async (until, words) => {
  processAfter = until;
  open();
  expect(await screen.findByText(words)).toBeTruthy();
});
