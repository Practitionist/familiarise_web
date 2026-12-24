/**
 * A paid purchase nobody has opened yet says, beside its buttons, that the
 * first play or download ends the refund window, and asks once before that
 * first access; a free claim, or a purchase already opened, does neither.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { BuyerFileList } from "@/components/digital-products/BuyerFileList";

const NOTE = "Playing or downloading a file ends your refund window.";
const video = {
  id: "as_9",
  name: "Lesson 1.mp4",
  sizeBytes: 1000,
  video: { durationSeconds: 60 },
  downloadable: true,
  badge: null,
  updatedAt: null,
  sectionId: null,
};
const pdf = {
  id: "as_2",
  name: "Guide.pdf",
  sizeBytes: 1000,
  video: null,
  downloadable: true,
  badge: null,
  updatedAt: null,
  sectionId: null,
};

const followed: string[] = [];
const followLink = (event: MouseEvent) => {
  const link = (event.target as Element | null)?.closest("a");
  if (!link) return;
  // jsdom cannot navigate; record where the browser would have gone.
  if (!event.defaultPrevented) followed.push(link.getAttribute("href") ?? "");
  event.preventDefault();
};

beforeEach(() => {
  followed.length = 0;
  document.addEventListener("click", followLink);
  global.fetch = vi.fn(async function () {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        url: "https://r2/products/as_9.mp4?sig=1",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    };
  }) as unknown as typeof fetch;
});
afterEach(() => document.removeEventListener("click", followLink));

it("asks before the first play of a refundable purchase, then never again", async () => {
  render(
    <BuyerFileList
      productId="dp_1"
      files={[video, pdf]}
      removed={[]}
      sections={[]}
      free={false}
      refundable
    />,
  );
  expect(screen.getByText(NOTE)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Play Lesson 1.mp4" }));
  const ask = await screen.findByRole("alertdialog");
  expect(ask.textContent).toContain(
    "You can get a refund for this purchase until you first play or download a file. Once you do, it can be refunded only if a file is faulty. If a file won't play or download, contact support and you can still get a refund.",
  );
  expect(
    within(ask).getByRole("link", { name: "contact support" }),
  ).toHaveProperty("pathname", "/support");
  expect(ask.textContent).not.toContain("can no longer be refunded");
  expect(global.fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  await waitFor(() =>
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/digital-products/dp_1/assets/as_9/play",
      expect.anything(),
    ),
  );
  expect(screen.queryByText(NOTE)).toBeNull();

  // The window is closed now: a download goes straight through.
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(followed).toEqual(["/api/digital-products/dp_1/assets/as_2/download"]);
});

it("a first play whose request fails leaves the window open, so the next play asks again", async () => {
  global.fetch = vi.fn(async function () {
    return {
      ok: false,
      status: 500,
      json: async () => ({ error: "Internal error" }),
    };
  }) as unknown as typeof fetch;
  render(
    <BuyerFileList
      productId="dp_1"
      files={[video, pdf]}
      removed={[]}
      sections={[]}
      free={false}
      refundable
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Play Lesson 1.mp4" }));
  await screen.findByRole("alertdialog");
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  await screen.findByText("Something went wrong. Try again.");
  // The server recorded no play, so the note is back while the player shows its error.
  expect(screen.getByText(NOTE)).toBeTruthy();

  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
  expect(await screen.findByRole("alertdialog")).toBeTruthy();
  expect(followed).toEqual([]);
});

it("holds the first download until it is confirmed, and Cancel downloads nothing", async () => {
  render(
    <BuyerFileList
      productId="dp_1"
      files={[pdf]}
      removed={[]}
      sections={[]}
      free={false}
      refundable
    />,
  );
  fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
  await screen.findByRole("alertdialog");
  expect(followed).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.getByText(NOTE)).toBeTruthy();

  fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
  await screen.findByRole("alertdialog");
  fireEvent.click(screen.getByRole("link", { name: "Download" }));
  expect(followed).toEqual(["/api/digital-products/dp_1/assets/as_2/download"]);
  await waitFor(() => expect(screen.queryByText(NOTE)).toBeNull());
});

it("shows no note and asks nothing once the window has ended or for a free claim", () => {
  for (const props of [
    { free: false, refundable: false },
    { free: true, refundable: false },
  ]) {
    const { unmount } = render(
      <BuyerFileList
        productId="dp_1"
        files={[pdf]}
        removed={[]}
        sections={[]}
        {...props}
      />,
    );
    expect(screen.queryByText(NOTE)).toBeNull();
    fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    unmount();
  }
  expect(followed).toHaveLength(2);
});
