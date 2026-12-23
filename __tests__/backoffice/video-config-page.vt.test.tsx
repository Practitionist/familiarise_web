/**
 * Video quality: a skeleton while the settings load, Save off until a value
 * differs from what was loaded, and a confirmation that says each change as
 * "from X to Y" and takes the reason.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import VideoConfigPageClient, {
  describeVideoChanges,
} from "@/components/dashboard/backoffice/VideoConfigPageClient";

const LOADED = {
  callTargetResolution: "720p",
  recordingQuality: "720p",
  screenshareTargetResolution: "1080p",
} as const;

const mockFetch = vi.fn();
let answerLoad: (config: unknown) => void = () => undefined;

function renderPage() {
  mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      return Promise.resolve({ ok: true, json: async () => ({}) });
    }
    return new Promise((resolve) => {
      answerLoad = (config) =>
        resolve({ ok: true, json: async () => ({ config }) });
    });
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <VideoConfigPageClient />
    </QueryClientProvider>,
  );
}

/** Picks an option in a Radix select, by keyboard as jsdom has no pointer capture. */
async function choose(label: string, option: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

beforeAll(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  mockFetch.mockReset();
});
afterEach(cleanup);

it("shows a skeleton, not an empty card, until the settings load", async () => {
  renderPage();

  expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

  answerLoad(LOADED);
  expect(
    await screen.findByRole("combobox", { name: "Call video" }),
  ).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

it("keeps Save off until a value differs from what was loaded, and off again when it is put back", async () => {
  renderPage();
  answerLoad(LOADED);
  const save = await screen.findByRole("button", { name: "Save" });
  expect(save).toBeDisabled();

  await choose("Call video", "1080p");
  expect(save).toBeEnabled();

  await choose("Call video", "720p");
  expect(save).toBeDisabled();
});

it("says the change in words and saves only the changed field with the reason", async () => {
  renderPage();
  answerLoad(LOADED);
  await screen.findByRole("button", { name: "Save" });
  await choose("Call video", "1080p");
  await choose("Recording", "1080p");

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Change video quality?")).toBeTruthy();
  expect(
    within(dialog)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual([
    "Call video: from 720p to 1080p",
    "Recording: from 720p to 1080p",
  ]);

  const confirm = within(dialog).getByRole("button", { name: "Save" });
  expect(confirm).toBeDisabled();
  expect(mockFetch.mock.calls.some(([, init]) => init?.method)).toBe(false);

  fireEvent.change(within(dialog).getByLabelText("Reason"), {
    target: { value: "Recordings were unreadable at 720p" },
  });
  fireEvent.click(confirm);

  await waitFor(() =>
    expect(mockFetch.mock.calls.some(([, init]) => init?.method)).toBe(true),
  );
  const [url, init] = mockFetch.mock.calls.find(([, i]) => i?.method) ?? [];
  expect(url).toBe("/api/admin/video-config");
  expect(init.method).toBe("PATCH");
  expect(JSON.parse(init.body)).toEqual({
    callTargetResolution: "1080p",
    recordingQuality: "1080p",
    reason: "Recordings were unreadable at 720p",
  });
});

it("names no vendor and makes no cost claim in the confirmation", () => {
  const lines = describeVideoChanges(LOADED, {
    ...LOADED,
    screenshareTargetResolution: "720p",
  });
  expect(lines).toEqual(["Screen share: from 1080p to 720p"]);
  expect(describeVideoChanges(LOADED, LOADED)).toEqual([]);
});
