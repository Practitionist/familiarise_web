/** The email row in the account settings and the public undo page. */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let searchParams = vi.hoisted(() => new URLSearchParams());
const leave = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useSearchParams: () => searchParams }));
vi.mock("../../lib/auth/sign-out", () => ({
  leaveEndedSession: (to: string) => leave(to),
  signOutEverywhere: (to: string) => leave(to),
}));

import UndoPage, { metadata } from "../../app/auth/email-change/undo/page";
import { EmailSection } from "../../components/dashboard/account/EmailSection";

const fetchMock = vi.fn();
const answer = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status });
const sent = () =>
  fetchMock.mock.calls.map(([path, init]) => [path, JSON.parse(init.body)]);

beforeEach(() => {
  vi.clearAllMocks();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  searchParams = new URLSearchParams();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

it("sends a code, shows a refused one, then leaves for the sign-in page", async () => {
  fetchMock
    .mockResolvedValueOnce(answer(200, { status: true }))
    .mockResolvedValueOnce(
      answer(400, { error: "Check the code.", code: "INVALID_OTP" }),
    )
    .mockResolvedValueOnce(answer(200, { status: true }));
  render(<EmailSection />);

  type("New email", "asha@example.com");
  press("Send the code");
  expect(await screen.findByText("asha@example.com")).toBeVisible();

  type("Code", "111111");
  press("Change my email");
  expect(await screen.findByText("Check the code.")).toBeVisible();
  expect(leave).not.toHaveBeenCalled();

  type("Code", "222222");
  press("Change my email");
  await waitFor(() =>
    expect(leave).toHaveBeenCalledWith("/auth/signin?reason=email-changed"),
  );
  expect(sent()).toEqual([
    ["/api/user/email-change", { email: "asha@example.com" }],
    ["/api/user/email-change/confirm", { code: "111111" }],
    ["/api/user/email-change/confirm", { code: "222222" }],
  ]);
});

it("keeps the address in its field when it is refused", async () => {
  fetchMock.mockResolvedValue(answer(403, { error: "Not here." }));
  render(<EmailSection />);
  type("New email", "asha@example.com");
  press("Send the code");
  expect(await screen.findByText("Not here.")).toBeVisible();
  expect(screen.getByLabelText("New email")).toHaveValue("asha@example.com");
});

it("sends no referrer from the undo page and keeps it out of search", () => {
  expect(metadata).toMatchObject({
    referrer: "no-referrer",
    robots: { index: false, follow: false },
  });
});

it("asks for the old address when there is no link", async () => {
  fetchMock.mockResolvedValue(answer(200, { status: true }));
  render(<UndoPage />);
  type("Old email", "old@example.com");
  press("Send the link");
  expect(await screen.findByText("Check your email")).toBeVisible();
  expect(sent()).toEqual([
    ["/api/user/email-change/undo/request", { email: "old@example.com" }],
  ]);
});

it("undoes nothing on open; the button sends the token and drops it from the address", async () => {
  fetchMock.mockResolvedValue(answer(200, { status: true }));
  searchParams = new URLSearchParams("token=tok_1");
  window.history.replaceState(null, "", "/auth/email-change/undo?token=tok_1");
  render(<UndoPage />);
  expect(fetchMock).not.toHaveBeenCalled();

  press("Undo the change");
  expect(await screen.findByText("Your email is back")).toBeVisible();
  expect(sent()).toEqual([["/api/user/email-change/undo", { token: "tok_1" }]]);
  expect(window.location.search).toBe("");
  // Somebody signed in to another account here must reach the reset page too.
  press("Choose a new password");
  expect(leave).toHaveBeenCalledWith("/auth/forgot-password");
});

it("says plainly that an erasure which has started can't be stopped", async () => {
  fetchMock.mockResolvedValue(
    answer(200, { status: true, erasureUnderWay: true }),
  );
  searchParams = new URLSearchParams("token=tok_1");
  render(<UndoPage />);
  press("Undo the change");
  expect(await screen.findByText("Your email is back")).toBeVisible();
  expect(
    screen.getByText(/already started. It can't be stopped/),
  ).toBeVisible();
});

it("keeps the button after a limit, and offers a new link after a refusal", async () => {
  fetchMock
    .mockResolvedValueOnce(answer(429, { error: "Too many requests." }))
    .mockResolvedValueOnce(answer(400, { error: "This link has expired." }));
  searchParams = new URLSearchParams("token=tok_1");
  render(<UndoPage />);

  press("Undo the change");
  expect(await screen.findByText("Too many requests.")).toBeVisible();
  press("Undo the change");
  expect(await screen.findByText("This link has expired.")).toBeVisible();
  press("Ask for a new link");
  expect(screen.getByLabelText("Old email")).toBeVisible();
});
