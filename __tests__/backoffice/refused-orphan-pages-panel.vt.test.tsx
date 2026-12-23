/**
 * The storage-files review on the back-office Recordings page: one line while
 * files with no recording wait, nothing when none do. Opened, it lists each
 * batch's files from the GET route, selects all, asks for a
 * confirmation that states the count and that deletion is permanent, posts
 * the selected keys, shows the outcome counts and reloads the list.
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

// jsdom has no matchMedia for the real dialog; this stand-in shows what the panel asks it to say.
vi.mock("@/components/dashboard/ConfirmDialog", () => ({
  ConfirmDialog: ({
    trigger,
    title,
    description,
    onConfirm,
    requireReason,
  }: {
    trigger: ReactNode;
    title: ReactNode;
    description: ReactNode;
    onConfirm: (ctx: { reason?: string }) => Promise<void>;
    requireReason?: { label: string };
  }) => (
    <div>
      {trigger}
      <p data-testid="confirm-title">{title}</p>
      <p data-testid="confirm-description">{description}</p>
      {/* Like the real dialog, a reason reaches onConfirm only when the panel asks for one. */}
      <button
        type="button"
        onClick={() =>
          void onConfirm({
            reason: requireReason ? "Reviewed old files" : undefined,
          })
        }
      >
        Confirm
      </button>
    </div>
  ),
}));

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (url: string, init?: RequestInit) => mockFetch(url, init),
}));

import { RefusedOrphanPagesPanel } from "@/components/dashboard/backoffice/recordings/RefusedOrphanPagesPanel";

const DAY = 24 * 60 * 60 * 1000;
const orphan = (id: string) => ({
  key: `recordings/${id}/recording.mp4`,
  lastModified: "2026-11-20T06:00:00.000Z",
  ageMs: 3 * DAY + 2 * 60 * 60 * 1000,
});
const review = (orphans: ReturnType<typeof orphan>[]) => ({
  state: "ready",
  total: 1,
  offset: 0,
  limit: 3,
  pages: [{ cursor: "", listed: 4, named: 1, orphans }],
});
// jsdom has no Response; the panel reads only ok, status and json().
const json = (body: unknown, status = 200) =>
  Promise.resolve({
    ok: status < 400,
    status,
    json: async () => body,
  });

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = (url: RequestInfo | URL, init?: RequestInit) =>
    mockFetch(String(url), init);
});

/** Opens the review from its one-line notice. */
const openReview = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "Review" }));

it("is one line naming how many files wait, and opens the review on request", async () => {
  mockFetch.mockImplementation(() =>
    json(review([orphan("a"), orphan("b"), orphan("c")])),
  );
  const { container } = render(<RefusedOrphanPagesPanel canDelete />);
  expect(
    await screen.findByText("3 storage files have no recording."),
  ).toBeTruthy();
  // Closed, it is the line and its button: no file, no table, no jargon.
  expect(screen.queryByText("recordings/a/recording.mp4")).toBeNull();
  expect(screen.queryByRole("table")).toBeNull();
  expect(container.textContent).not.toMatch(/bucket|sweep|refused/i);

  await openReview();
  expect(await screen.findByText("recordings/a/recording.mp4")).toBeTruthy();
  expect(screen.getByText("Storage files with no recording")).toBeTruthy();
  expect(container.textContent).not.toMatch(/bucket|sweep|refused/i);

  fireEvent.click(screen.getByRole("button", { name: "Hide" }));
  expect(screen.queryByText("recordings/a/recording.mp4")).toBeNull();
});

it("renders nothing when no file waits, even while an emptied batch is still listed", async () => {
  mockFetch.mockImplementation(() => json(review([])));
  const { container } = render(<RefusedOrphanPagesPanel canDelete />);
  await waitFor(() => expect(mockFetch).toHaveBeenCalled());
  await act(async () => undefined);
  expect(container).toBeEmptyDOMElement();
});

it("says one file in the singular, and at least so many when more batches wait unread", async () => {
  mockFetch.mockImplementationOnce(() => json(review([orphan("a")])));
  const one = render(<RefusedOrphanPagesPanel canDelete />);
  expect(
    await screen.findByText("1 storage file has no recording."),
  ).toBeTruthy();
  one.unmount();

  mockFetch.mockImplementationOnce(() =>
    json({ ...review([orphan("a"), orphan("b")]), total: 7 }),
  );
  render(<RefusedOrphanPagesPanel canDelete />);
  expect(
    await screen.findByText("At least 2 storage files have no recording."),
  ).toBeTruthy();
});

it("lists the files, deletes the selected ones behind a stated confirmation and reloads", async () => {
  mockFetch
    .mockImplementationOnce(() => json(review([orphan("a"), orphan("b")])))
    .mockImplementationOnce(() =>
      json({ deleted: 1, skipped: 1, failed: 0, opsActionId: "ops-1" }),
    )
    .mockImplementationOnce(() => json(review([])));

  render(<RefusedOrphanPagesPanel canDelete />);
  await openReview();
  expect(await screen.findByText("recordings/a/recording.mp4")).toBeTruthy();
  expect(screen.getByText("First batch of files")).toBeTruthy();
  expect(screen.getAllByText("3 d 2 h")).toHaveLength(2);
  expect(
    screen.getByRole("button", { name: "Delete selected (0)" }),
  ).toHaveProperty("disabled", true);

  fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
  expect(
    screen.getByRole("button", { name: "Delete selected (2)" }),
  ).toHaveProperty("disabled", false);
  expect(screen.getByTestId("confirm-title").textContent).toBe(
    "Delete 2 files?",
  );
  expect(screen.getByTestId("confirm-description").textContent).toMatch(
    /2 files are deleted .* for good; this cannot be undone/,
  );

  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  expect(
    await screen.findByText("Deleted 1, skipped 1, failed 0."),
  ).toBeTruthy();
  const [url, init] = mockFetch.mock.calls[1];
  expect(url).toBe("/api/admin/recordings/refused-orphan-pages");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({
    cursor: "",
    keys: ["recordings/a/recording.mp4", "recordings/b/recording.mp4"],
    reason: "Reviewed old files",
  });
  await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));
  expect(
    await screen.findByText("Nothing left to delete in this batch"),
  ).toBeTruthy();
  expect(
    screen.getByText(
      /stays listed until the nightly cleanup reads this exact batch again/,
    ),
  ).toBeTruthy();
});

it("renders nothing where recording storage is not set up", async () => {
  mockFetch.mockImplementationOnce(() => json({ state: "unconfigured" }));
  const { container } = render(<RefusedOrphanPagesPanel canDelete />);
  await waitFor(() => expect(mockFetch).toHaveBeenCalled());
  await act(async () => undefined);
  expect(container).toBeEmptyDOMElement();
});

it("shows a viewer who may not delete the files with no delete control and who can clear them", async () => {
  mockFetch.mockImplementationOnce(() => json(review([orphan("a")])));
  render(<RefusedOrphanPagesPanel canDelete={false} />);
  await openReview();
  expect(await screen.findByText("recordings/a/recording.mp4")).toBeTruthy();
  expect(
    screen.getByText("Only an admin can delete these files."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Delete selected/ })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

type Page = { cursor: string; orphans: ReturnType<typeof orphan>[] };
const ready = (total: number, offset: number, pages: Page[]) => ({
  state: "ready",
  total,
  offset,
  limit: 3,
  pages: pages.map((p) => ({ listed: 4, named: 1, ...p })),
});
const threePages = (offset: number): Page[] =>
  [0, 1, 2].map((i) => ({
    cursor: `c${offset + i}`,
    orphans: [orphan(`p${offset + i}`)],
  }));
const offsetOf = (url: string) =>
  Number(new URL(url, "https://x.test").searchParams.get("offset"));

it("shows the page last asked for when an earlier request answers after it", async () => {
  const late: Array<() => void> = [];
  mockFetch.mockImplementation((url: string) => {
    const offset = offsetOf(url);
    const body = json(ready(9, offset, threePages(offset)));
    if (offset !== 6) return body;
    // The request for the last pages answers only when the test says so.
    return new Promise((resolve) => late.push(() => resolve(body)));
  });

  render(<RefusedOrphanPagesPanel canDelete />);
  await openReview();
  expect(await screen.findByText("Batches 1–3 of 9")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByText("Batches 4–6 of 9")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await waitFor(() => expect(late).toHaveLength(1));
  // The old pager is still showing pages 4–6, so Previous asks for the first pages.
  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  expect(await screen.findByText("Batches 1–3 of 9")).toBeTruthy();

  // A macrotask lets every step of the late answer run before the check.
  await act(async () => {
    late[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.getByText("Batches 1–3 of 9")).toBeTruthy();
  expect(screen.queryByText("Batches 7–9 of 9")).toBeNull();
  expect(screen.getByText("recordings/p0/recording.mp4")).toBeTruthy();
});

it("moves back to the last pages that exist when the list shrinks under the current offset", async () => {
  let total = 4;
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      total = 3;
      return json({ deleted: 1, skipped: 0, failed: 0, opsActionId: "ops-1" });
    }
    const offset = offsetOf(url);
    const pages =
      offset === 0
        ? threePages(0)
        : offset < total
          ? [{ cursor: "c3", orphans: [orphan("p3")] }]
          : [];
    return json(ready(total, offset, pages));
  });

  render(<RefusedOrphanPagesPanel canDelete />);
  await openReview();
  expect(await screen.findByText("Batches 1–3 of 4")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByText("recordings/p3/recording.mp4")).toBeTruthy();

  fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

  expect(await screen.findByText("recordings/p0/recording.mp4")).toBeTruthy();
  expect(screen.queryByText("No refused pages")).toBeNull();
  const offsets = mockFetch.mock.calls
    .filter(([, init]) => init?.method !== "POST")
    .map(([url]) => offsetOf(url));
  expect(offsets).toEqual([0, 3, 3, 0]);
});

it("deletes and counts only the selected files that are still listed after a refresh", async () => {
  let refreshed = false;
  mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      refreshed = true;
      return json({ deleted: 1, skipped: 0, failed: 0, opsActionId: "ops-1" });
    }
    return json(
      ready(2, 0, [
        {
          cursor: "",
          orphans: refreshed ? [orphan("b")] : [orphan("a"), orphan("b")],
        },
        { cursor: "c1", orphans: refreshed ? [] : [orphan("c")] },
      ]),
    );
  });

  render(<RefusedOrphanPagesPanel canDelete />);
  await openReview();
  fireEvent.click(
    await screen.findByRole("checkbox", {
      name: "Select recordings/a/recording.mp4",
    }),
  );
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Select recordings/c/recording.mp4" }),
  );
  // Delete the second page's file; the refresh drops file a from the first page.
  fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[1]);
  expect(
    await screen.findByText("Nothing left to delete in this batch"),
  ).toBeTruthy();

  expect(
    screen.getByRole("button", { name: "Delete selected (0)" }),
  ).toHaveProperty("disabled", true);
  expect(screen.getByTestId("confirm-title").textContent).toBe(
    "Delete 0 files?",
  );

  fireEvent.click(
    screen.getByRole("checkbox", { name: "Select recordings/b/recording.mp4" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() =>
    expect(
      mockFetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(2),
  );
  const [, last] = mockFetch.mock.calls.filter(
    ([, init]) => init?.method === "POST",
  )[1];
  expect(JSON.parse(last.body).keys).toEqual(["recordings/b/recording.mp4"]);
});
