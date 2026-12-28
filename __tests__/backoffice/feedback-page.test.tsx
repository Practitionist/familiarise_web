/**
 * Feedback: three counted tabs over the stored statuses, the full text beside
 * the list, each next step, and Mark seen for the ticked ones, which says
 * which were left alone.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  dialog,
  press,
  reads,
  renderConsole,
  reply,
  row,
  sent,
  serve,
  toast,
} from "./console-page";

import { FeedbackPage } from "@/components/dashboard/shared/FeedbackPage";
import { feedbackBatchSchema } from "@/schemas/backoffice/feedback";

const API = "/api/staff/feedbacks";
const A = "0191a1b2-0000-7000-8000-00000000000a";
const B = "0191a1b2-0000-7000-8000-00000000000b";

const feedback = (over: object = {}) => ({
  id: A,
  title: "Calendar sync",
  description: "Please add Outlook.\nGoogle alone is not enough for my team.",
  rating: 4,
  category: "FEATURE_REQUEST",
  status: "PENDING",
  user: {
    id: "u-asha",
    name: "Asha Rao",
    email: "asha@example.test",
    image: null,
    role: "USER",
  },
  createdAt: "2026-11-16T09:00:00.000Z",
  updatedAt: "2026-11-16T09:00:00.000Z",
  ...over,
});
const open = (rows: object[], query = "", routes: object = {}) => {
  serve({
    [API]: {
      feedbacks: rows,
      counts: { new: 4, seen: 5, done: 6 },
      categories: ["BUG_REPORT", "FEATURE_REQUEST"],
      pagination: { total: rows.length, page: 1, limit: 20, totalPages: 1 },
    },
    [`PATCH ${API}/${A}`]: {},
    ...routes,
  });
  renderConsole(<FeedbackPage />, { path: `/feedback${query}`, role: "STAFF" });
};

it("opens on the new ones, with each tab counted from the one read", async () => {
  open([feedback()]);
  await row("Calendar sync");
  for (const name of ["New 4", "Seen 5", "Done 6"])
    expect(screen.getByRole("tab", { name })).toBeInTheDocument();
  expect(reads(API)).toHaveLength(1);
  expect(Object.fromEntries(reads(API)[0].searchParams)).toEqual({
    state: "new",
    order: "desc",
    page: "1",
    limit: "20",
  });
});

it("asks for what the address holds, and says what is empty and what is only filtered", async () => {
  open([], "?state=done&category=BUG_REPORT&rating=2");
  expect(
    await screen.findByText("Nothing matches these filters"),
  ).toBeInTheDocument();
  expect(Object.fromEntries(reads(API)[0].searchParams)).toMatchObject({
    state: "done",
    category: "BUG_REPORT",
    rating: "2",
  });
  open([], "?state=done");
  expect(
    await screen.findByText("Nothing is marked as done"),
  ).toBeInTheDocument();
});

it("opens the full text with its author, and writes to them as a case about it", async () => {
  open([feedback()]);
  press("Calendar sync", await row("Calendar sync"));
  const drawer = await dialog();
  expect(drawer.getByText(/Google alone is not enough/)).toBeInTheDocument();
  expect(drawer.getByRole("link", { name: "Asha Rao" })).toHaveAttribute(
    "href",
    "/dashboard/staff/users/u-asha",
  );
  press("Write to them", drawer);
  const compose = await dialog();
  expect(compose.getByText(/asha@example\.test/)).toBeInTheDocument();
  expect(screen.getByDisplayValue("Calendar sync")).toBeInTheDocument();
});

it.each([
  ["PENDING", "", "Mark seen", "ACKNOWLEDGED", "Marked as seen"],
  ["ACKNOWLEDGED", "?state=seen", "Mark done", "RESOLVED", "Marked as done"],
  ["IN_PROGRESS", "?state=seen", "Mark done", "RESOLVED", "Marked as done"],
  ["CLOSED", "?state=done", "Open again", "PENDING", "Open again"],
])(
  "a %s one offers its next step, %s %s",
  async (status, query, button, written, said) => {
    open([feedback({ status })], query);
    press(button, await row("Calendar sync"));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      method: "PATCH",
      url: `${API}/${A}`,
      body: { status: written },
    });
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: said }));
  },
);

it("says what the route said when someone else changed it first", async () => {
  open([feedback()], "", {
    [`PATCH ${API}/${A}`]: reply(409, { error: "Someone changed it already." }),
  });
  press("Mark seen", await row("Calendar sync"));
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      title: "The feedback was not updated",
      description: "Someone changed it already.",
      variant: "destructive",
    }),
  );
});

describe("marking the ticked ones seen", () => {
  it("sends them in one request, and names each one that was left alone", async () => {
    open([feedback(), feedback({ id: B, title: "Dark mode" })], "", {
      [`POST ${API}/batch`]: {
        results: [
          { id: A, title: "Calendar sync", ok: true },
          { id: B, title: "Dark mode", ok: false, error: "Already seen." },
        ],
      },
    });
    await row("Dark mode");
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Tick all on this page" }),
    );
    press("Mark 2 seen");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(feedbackBatchSchema.parse(sent()[0].body)).toEqual({
      ids: [A, B],
      status: "ACKNOWLEDGED",
    });
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("1 marked as seen, 1 could not be:");
    expect(notice).toHaveTextContent("Dark mode: Already seen.");
    // The live region holds text only: the button sits beside it.
    expect(within(notice).queryByRole("button")).toBeNull();
    press("Close");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("is only offered on the new ones", async () => {
    open([feedback({ status: "ACKNOWLEDGED" })], "?state=seen");
    await row("Calendar sync");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});
