/**
 * The refused-pages panel on the back-office Recordings page: it lists each
 * refused page's unnamed files from the GET route, selects all, asks for a
 * confirmation that states the count and that deletion is permanent, posts
 * the selected keys, shows the outcome counts and reloads the list.
 */
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

// jsdom has no matchMedia for the real dialog; this stand-in shows what the panel asks it to say.
jest.mock("@/components/dashboard/ConfirmDialog", () => ({
  ConfirmDialog: ({
    trigger,
    title,
    description,
    onConfirm,
  }: {
    trigger: ReactNode;
    title: ReactNode;
    description: ReactNode;
    onConfirm: (ctx: { reason?: string }) => Promise<void>;
  }) => (
    <div>
      {trigger}
      <p data-testid="confirm-title">{title}</p>
      <p data-testid="confirm-description">{description}</p>
      <button
        type="button"
        onClick={() => void onConfirm({ reason: "Reviewed old files" })}
      >
        Confirm
      </button>
    </div>
  ),
}));

const mockFetch = jest.fn();
jest.mock("@/lib/auth/reauth-client", () => ({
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
  global.fetch = (url: RequestInfo | URL, init?: RequestInit) =>
    mockFetch(String(url), init);
});

it("lists the files, deletes the selected ones behind a stated confirmation and reloads", async () => {
  mockFetch
    .mockImplementationOnce(() => json(review([orphan("a"), orphan("b")])))
    .mockImplementationOnce(() =>
      json({ deleted: 1, skipped: 1, failed: 0, opsActionId: "ops-1" }),
    )
    .mockImplementationOnce(() => json(review([])));

  render(<RefusedOrphanPagesPanel canDelete />);
  expect(await screen.findByText("recordings/a/recording.mp4")).toBeTruthy();
  expect(screen.getByText("First page of the bucket")).toBeTruthy();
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
    await screen.findByText("Nothing left to delete on this page"),
  ).toBeTruthy();
});

it("shows storage-not-configured as a state", async () => {
  mockFetch.mockImplementationOnce(() => json({ state: "unconfigured" }));
  render(<RefusedOrphanPagesPanel canDelete />);
  expect(
    await screen.findByText("Recording storage is not configured"),
  ).toBeTruthy();
});

it("shows a viewer who may not delete the files with no delete control and who can clear them", async () => {
  mockFetch.mockImplementationOnce(() => json(review([orphan("a")])));
  render(<RefusedOrphanPagesPanel canDelete={false} />);
  expect(await screen.findByText("recordings/a/recording.mp4")).toBeTruthy();
  expect(
    screen.getByText("Only an admin can delete these files."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Delete selected/ })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});
