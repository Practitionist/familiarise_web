/** The pages behind privacy mail: opening one spends nothing, and the token never stays in the address. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import DownloadPage from "../../app/auth/data-export/page";
import KeepPage from "../../app/auth/keep-account/page";
import KeepAddressPage from "../../app/auth/keep-address/page";

const fetchMock = vi.fn();
const answer = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.clearAllMocks();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PAGES = [
  ["keep-account", KeepPage, "Keep my account", "Your account stays open"],
  [
    "keep-address",
    KeepAddressPage,
    "Stop the move",
    "Your account stays where it is",
  ],
  ["data-export", DownloadPage, "Download my data", "Your file is downloading"],
] as const;

it.each(PAGES)(
  "%s: only the button posts the token",
  async (path, Page, button, done) => {
    fetchMock.mockResolvedValue(answer(200, {}));
    window.history.replaceState(null, "", `/auth/${path}#token=tok_1`);
    render(<Page />);
    const press = await screen.findByRole("button", { name: button });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("");

    fireEvent.click(press);
    expect(await screen.findByText(done)).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      token: "tok_1",
    });
  },
);

it.each(PAGES)(
  "%s: keeps the button after a limit, and says when the link is over",
  async (path, Page, button) => {
    fetchMock
      .mockResolvedValueOnce(answer(429, { error: "Too many requests." }))
      .mockResolvedValueOnce(answer(400, { error: "The link is over." }));
    window.history.replaceState(null, "", `/auth/${path}#token=tok_1`);
    render(<Page />);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    expect(await screen.findByText("Too many requests.")).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: button }));
    expect(await screen.findByText("The link is over.")).toBeVisible();
    expect(screen.queryByRole("button", { name: button })).toBeNull();
  },
);

it.each(PAGES)("%s: explains a visit without a link", async (path, Page) => {
  window.history.replaceState(null, "", `/auth/${path}`);
  render(<Page />);
  expect(
    await screen.findByText(/works only from the link in our email/),
  ).toBeVisible();
});
