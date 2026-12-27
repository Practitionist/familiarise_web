/**
 * Announcements: the banners by state, the confirmation before one goes on or
 * off everyone's screen, one form for a new one and an edit, and the count
 * confirmed before a post to everyone's notifications.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import {
  confirm,
  dialog,
  press,
  reads,
  renderConsole,
  reply,
  row,
  sent,
  serve,
  type,
} from "../backoffice/console-page";

import { AnnouncementsPage } from "@/components/dashboard/shared/AnnouncementsPage";
import {
  CreateAnnouncementSchema,
  UpdateAnnouncementSchema,
} from "@/schemas/announcements";

const LIST = "/api/announcements/manage";
const AUDIENCE = "/api/announcements/audience";
const soon = () => new Date(Date.now() + 48 * 3_600_000).toISOString();

const announcement = (over: object = {}) => ({
  id: "a-1",
  title: "Diwali hours",
  content: "Support is closed on Friday",
  isActive: true,
  startDate: null,
  endDate: null,
  backgroundColor: "#000000",
  textColor: "#FFFFFF",
  linkUrl: null,
  linkText: null,
  createdAt: "2026-11-16T09:00:00.000Z",
  ...over,
});
const page = (rows: object[], over: object = {}) => ({
  success: true,
  data: rows,
  total: rows.length,
  page: 1,
  limit: 20,
  ...over,
});
const open = (rows: object[], query = "", routes: object = {}) => {
  serve({
    [LIST]: page(rows),
    "POST /api/announcements": {},
    "PATCH /api/announcements/a-1": {},
    ...routes,
  });
  renderConsole(<AnnouncementsPage />, { path: `/announcements${query}` });
};
const statesAsked = () =>
  reads(LIST).map((url) => url.searchParams.get("state"));

describe("the list", () => {
  it("opens on what is showing now, and asks for the state in the address", async () => {
    open([announcement()]);
    await row("Diwali hours");
    expect(statesAsked()).toEqual(["live"]);
    open([], "?state=scheduled");
    expect(await screen.findByText("Nothing is planned")).toBeInTheDocument();
    expect(statesAsked()).toEqual(["scheduled"]);
  });

  it("says each one's state, and offers no switch on one that has ended", async () => {
    open(
      [
        announcement({ title: "Now" }),
        announcement({ id: "a-2", title: "Later", startDate: soon() }),
        announcement({ id: "a-3", title: "Off", isActive: false }),
        announcement({
          id: "a-4",
          title: "Over",
          endDate: "2026-01-01T00:00:00.000Z",
        }),
      ],
      "?state=all",
    );
    const on = await row("Now");
    expect(on.getByRole("button", { name: "Take it down" })).toBeVisible();
    const off = await row("Off");
    expect(off.getByRole("button", { name: "Put it up" })).toBeVisible();
    const over = await row("Over");
    expect(over.queryByRole("button", { name: /Put it|Take it/ })).toBeNull();
    // Every state is no state at all.
    expect(statesAsked()).toEqual([null]);
  });

  it("says a failed read failed", async () => {
    open([], "", { [LIST]: reply(500, {}) });
    expect(
      await screen.findByText("Announcements could not be loaded"),
    ).toBeInTheDocument();
  });

  it("goes back to the last page that has rows once the only one on a page is deleted", async () => {
    let live = Array.from({ length: 21 }, (_, i) => i + 1);
    open([], "?page=2", {
      [LIST]: (url: URL) => {
        const at = Number(url.searchParams.get("page"));
        return page(
          live
            .slice((at - 1) * 20, at * 20)
            .map((n) => announcement({ id: `a-${n}`, title: `Banner ${n}` })),
          { total: live.length, page: at },
        );
      },
      "DELETE /api/announcements/a-21": () => {
        live = live.filter((n) => n !== 21);
        return {};
      },
    });
    press("Delete", await row("Banner 21"));
    await confirm("Delete it");
    await waitFor(() => expect(window.location.search).toBe(""));
  });
});

describe("before one goes on or off everyone's screen", () => {
  it.each([
    [announcement(), "", "Take it down", /for everyone now/, false],
    [
      announcement({ isActive: false }),
      "?state=draft",
      "Put it up",
      /to everyone now/,
      true,
    ],
  ])(
    "asks, and writes only once confirmed",
    async (one, query, button, asks, on) => {
      open([one], query);
      press(button, await row("Diwali hours"));
      const shown = await dialog();
      expect(shown.getByText(asks)).toBeInTheDocument();
      expect(sent()).toEqual([]);
      fireEvent.click(shown.getAllByRole("button")[1]);
      await waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0]).toEqual({
        method: "PATCH",
        url: "/api/announcements/a-1",
        body: { isActive: on },
      });
    },
  );

  it("asks nothing for one that isn't showing yet", async () => {
    open([announcement({ startDate: soon() })], "?state=scheduled");
    press("Take it down", await row("Diwali hours"));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("the form", () => {
  async function write() {
    open([]);
    press("Write one");
    type("Title", "Diwali hours");
    type("What it says", "Closed on Friday");
    return dialog();
  }

  it("sends start and end as the instants the India times name", async () => {
    const form = await write();
    // Off, so nothing goes on the site and nothing is asked.
    fireEvent.click(form.getByRole("switch", { name: "Show it on the site" }));
    type(/^From/, "2030-01-10T10:00");
    type(/^Until/, "2030-01-12T18:30");
    press("Make it", form);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toMatchObject({
      isActive: false,
      startDate: "2030-01-10T04:30:00.000Z",
      endDate: "2030-01-12T13:00:00.000Z",
      postToInbox: false,
    });
    expect(CreateAnnouncementSchema.safeParse(sent()[0].body).success).toBe(
      true,
    );
  });

  it("refuses an end that is not after the start before anything is sent", async () => {
    const form = await write();
    type(/^From/, "2030-01-10T10:00");
    type(/^Until/, "2030-01-10T10:00");
    expect(form.getByRole("alert")).toHaveTextContent(
      "The end time must be after the start time.",
    );
    expect(form.getByRole("button", { name: "Make it" })).toBeDisabled();
  });

  it("is the same form for an edit, with its dates, and clears one with null", async () => {
    open(
      [
        announcement({
          isActive: false,
          startDate: "2030-01-10T04:30:00.000Z",
          endDate: "2030-01-12T13:00:00.000Z",
        }),
      ],
      "?state=draft",
    );
    press("Change", await row("Diwali hours"));
    const form = await dialog();
    expect(form.getByLabelText("Title")).toHaveValue("Diwali hours");
    expect(form.getByLabelText(/^From/)).toHaveValue("2030-01-10T10:00");
    // Only a new one can also go to everyone's notifications.
    expect(form.queryByRole("checkbox")).toBeNull();
    type(/^Until/, "");
    press("Save it", form);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toMatchObject({
      startDate: "2030-01-10T04:30:00.000Z",
      endDate: null,
    });
    expect(UpdateAnnouncementSchema.safeParse(sent()[0].body).success).toBe(
      true,
    );
  });
});

describe("a post to everyone's notifications", () => {
  const tickInbox = async (answers: unknown[]) => {
    let asked = 0;
    open([], "", {
      [AUDIENCE]: () => answers[Math.min(asked++, answers.length - 1)],
    });
    press("Write one");
    type("Title", "Diwali hours");
    type("What it says", "Closed on Friday");
    const form = await dialog();
    const inbox = form.getByRole("checkbox", {
      name: "Also put it in everyone’s notifications",
    });
    fireEvent.click(inbox);
    return { form, inbox };
  };
  const count = (eligible: number | null) => ({
    success: true,
    data: { eligible, cap: 2000 },
  });

  it("needs the count ticked, and forgets a tick when the time changes", async () => {
    const { form } = await tickInbox([count(1234)]);
    const agree = await form.findByRole("checkbox", {
      name: /Send it to 1,234 people now/,
    });
    const make = form.getByRole("button", { name: "Make it" });
    expect(make).toBeDisabled();
    fireEvent.click(agree);
    await waitFor(() => expect(make).toBeEnabled());
    type(/^Until/, "2099-01-10T10:00");
    expect(make).toBeDisabled();
  });

  it("is refused over the most that can go at once, or when it can't be counted", async () => {
    const { form } = await tickInbox([count(null)]);
    expect(
      await form.findByText(/More than 2,000 people would get it/),
    ).toBeInTheDocument();
    expect(form.getByRole("button", { name: "Make it" })).toBeDisabled();
  });

  it("never offers an earlier count while it is counted again", async () => {
    let finish: (value: unknown) => void = () => undefined;
    const { form, inbox } = await tickInbox([
      count(5),
      new Promise((resolve) => {
        finish = resolve;
      }),
    ]);
    await form.findByRole("checkbox", { name: /5 people now/ });
    fireEvent.click(inbox);
    fireEvent.click(inbox);
    expect(form.getByText("Counting who can get it…")).toBeInTheDocument();
    expect(form.queryByRole("checkbox", { name: /5 people now/ })).toBeNull();
    finish(count(9));
    expect(
      await form.findByRole("checkbox", { name: /9 people now/ }),
    ).toBeInTheDocument();
  });
});
