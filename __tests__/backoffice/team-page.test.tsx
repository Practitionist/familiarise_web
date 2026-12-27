/**
 * Team: who is on it, one person's page with links to what they work on, and
 * the steps an admin may take about them. Nobody is offered a step on
 * themselves, and staff are offered none.
 */
import { onlineManager } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  refusal,
  renderConsole,
  reply,
  row,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { TeamPageClient } from "@/app/dashboard/(backoffice)/[tree]/team/TeamPageClient";
import { POST as addMember } from "@/app/api/admin/team/members/route";
import { PATCH as changeMember } from "@/app/api/admin/team/members/[userId]/route";
import { DELETE as resetTwoStep } from "@/app/api/admin/team/members/[userId]/two-factor/route";

const API = "/api/admin/team/members";
const member = (id: string, name: string, over: object = {}) => ({
  id,
  name,
  email: `${id}@example.test`,
  role: "STAFF",
  banned: false,
  twoFactorEnabled: true,
  lastActiveAt: "2026-12-09T10:00:00.000Z",
  openCases: 5,
  recentActions: 7,
  ...over,
});
const open = (
  members: object[],
  routes: object = {},
  role: "ADMIN" | "STAFF" = "ADMIN",
) => {
  serve({ [API]: { members, actionsSince: "2026-12-03" }, ...routes });
  renderConsole(<TeamPageClient />, { role });
};
const look = async (name: string) => {
  press(new RegExp(`^${name}`), await row(new RegExp(`^${name}`)));
  return dialog();
};

it("says each role in words, who is suspended and who has no two-step sign-in", async () => {
  open([
    member("viewer-1", "Asha Rao", { role: "ADMIN" }),
    member("ravi", "Ravi Shah", {
      banned: true,
      twoFactorEnabled: false,
      lastActiveAt: null,
      openCases: 1,
    }),
  ]);
  const me = await row(/Asha Rao/);
  expect(me.getByText(/Admin · 5 open cases · last here/)).toBeInTheDocument();
  expect(me.getByText(/\(you\)/)).toBeInTheDocument();
  const other = await row(/Ravi Shah/);
  expect(
    other.getByText(/Staff · 1 open case · never signed in/),
  ).toBeInTheDocument();
  expect(other.getByText("Suspended")).toBeInTheDocument();
  expect(other.getByText("No two-step sign-in")).toBeInTheDocument();
});

describe("one person", () => {
  it.each([
    ["viewer-1", "mine"],
    ["ravi", "all"],
  ])(
    "%s's cases open the inbox on %s, and their work the log",
    async (id, view) => {
      open([member(id, "Ravi Shah")]);
      const drawer = await look("Ravi Shah");
      expect(drawer.getByRole("link", { name: "5" })).toHaveAttribute(
        "href",
        `/dashboard/admin/support?view=${view}`,
      );
      expect(drawer.getByRole("link", { name: "7" })).toHaveAttribute(
        "href",
        `/dashboard/admin/money/audit?actorUserId=${id}&since=2026-12-03`,
      );
    },
  );

  it("shows staff nothing they may not read, and no step", async () => {
    open([member("ravi", "Ravi Shah", { recentActions: null })], {}, "STAFF");
    const drawer = await look("Ravi Shah");
    expect(drawer.queryByText(/Things done/)).toBeNull();
    expect(
      drawer.queryByRole("button", { name: /Suspend|Reset|Send|Make them/ }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Add someone" })).toBeNull();
  });

  it("follows the list when a colleague changes them meanwhile", async () => {
    let banned = false;
    open([], {
      [API]: () => ({
        members: [member("ravi", "Ravi Shah", { banned })],
        actionsSince: "2026-12-03",
      }),
    });
    const drawer = await look("Ravi Shah");
    expect(drawer.getByRole("button", { name: "Suspend" })).toBeEnabled();
    banned = true;
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    expect(
      await drawer.findByRole("button", { name: "Let them back" }),
    ).toBeEnabled();
    expect(drawer.queryByRole("button", { name: "Suspend" })).toBeNull();
  });

  it("offers nobody a step that locks themselves out", async () => {
    open([member("viewer-1", "Asha Rao")]);
    const drawer = await look("Asha Rao");
    expect(
      drawer.queryByRole("button", { name: /Suspend|Reset|Make them/ }),
    ).toBeNull();
  });
});

describe("the steps", () => {
  it("suspend says what it cancels, and CANCEL confirms one length only", async () => {
    open([member("ravi", "Ravi Shah")], {
      "/api/admin/users/ravi/cancel-impact": { booked: 0, hosted: 1 },
      [`PATCH ${API}/ravi`]: {},
    });
    press("Suspend", await look("Ravi Shah"));
    const shown = await dialog();
    expect(await shown.findByText(/1 upcoming booking/)).toBeInTheDocument();
    type("Reason", "left the company");
    type(/to confirm/, "CANCEL");
    type("For how many days", "14");
    expect(shown.getByLabelText(/to confirm/)).toHaveValue("");
    type(/to confirm/, "CANCEL");
    await confirm("Suspend");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({
      action: "suspend",
      suspensionDays: 14,
      confirm: "CANCEL",
      reason: "left the company",
    });
    expect(bodyOf(changeMember).safeParse(sent()[0].body).success).toBe(true);
  });

  it.each([
    ["STAFF", "Make them an admin", "ADMIN", /refunds of any size/],
    ["ADMIN", "Make them staff", "STAFF", /closed to them from now on/],
  ])(
    "from %s, %s says what changes, asks why and shows a refusal",
    async (role, step, to, says) => {
      open([member("ravi", "Ravi Shah", { role })], {
        [`PATCH ${API}/ravi`]: refusal("NO_LONGER_ADMIN", "Not any more."),
      });
      press(step, await look("Ravi Shah"));
      const shown = await dialog();
      expect(shown.getByText(says)).toBeInTheDocument();
      expect(shown.getByText("Signed out everywhere")).toBeInTheDocument();
      expect(shown.getByRole("button", { name: step })).toBeDisabled();
      type("Reason", "takes over payouts");
      await confirm(step);
      expect(await screen.findByText("Not any more.")).toBeInTheDocument();
      expect(sent()[0].body).toEqual({
        action: "change-role",
        role: to,
        reason: "takes over payouts",
      });
      expect(bodyOf(changeMember).safeParse(sent()[0].body).success).toBe(true);
    },
  );

  it("resetting two-step sign-in asks to check who asked, and shows a refusal", async () => {
    open([member("ravi", "Ravi Shah")], {
      [`DELETE ${API}/ravi/two-factor`]: refusal("LAST_ADMIN", "Not this one."),
    });
    press("Reset two-step sign-in", await look("Ravi Shah"));
    expect(
      (await dialog()).getByText(/Make sure it is really them who asked/),
    ).toBeInTheDocument();
    type("Reason", "lost their phone");
    await confirm("Reset two-step sign-in");
    expect(await screen.findByText("Not this one.")).toBeInTheDocument();
    expect(bodyOf(resetTwoStep).safeParse(sent()[0].body).success).toBe(true);
  });

  it("adding someone says if the email didn't go", async () => {
    open([], { [`POST ${API}`]: { setupLinkSent: false } });
    press("Add someone");
    type("Full name", " Nisha George ");
    type("Email", "nisha@example.test");
    fireEvent.click(screen.getByLabelText(/^Admin/));
    type("Reason", "joins the finance team");
    await confirm("Add them");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: expect.stringContaining("the email didn’t go"),
      }),
    );
    expect(bodyOf(addMember).parse(sent()[0].body)).toMatchObject({
      name: "Nisha George",
      email: "nisha@example.test",
      role: "ADMIN",
    });
  });
});

it("says a failed read failed", async () => {
  open([], { [API]: reply(500, {}) });
  expect(
    await screen.findByText("The team could not be loaded"),
  ).toBeInTheDocument();
});
