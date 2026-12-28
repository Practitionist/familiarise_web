/**
 * Whether the site is open, and each step that pauses, closes or opens it:
 * what people will find, what is sent, the typed word before it closes, and
 * the secret that stays masked until it is asked for.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import {
  confirm,
  dialog,
  press,
  reads,
  renderConsole,
  reply,
  sent,
  serve,
  toast,
  type,
} from "../backoffice/console-page";

const refreshBanner = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/providers/MaintenanceProvider", () => ({
  useMaintenanceState: () => ({ refresh: refreshBanner }),
}));
vi.mock("@/components/dashboard/MaintenanceBookingRemediation", () => ({
  MaintenanceBookingRemediation: () => null,
}));

import MaintenanceControls from "@/components/dashboard/MaintenanceControls";

const API = "/api/admin/maintenance";
const SECRET = "s3cr3t-bypass-token";
const COOKIE = "signed.cookie.value";

const windowRow = (over: object = {}) => ({
  id: "w-1",
  phase: "OFFLINE",
  reason: "Moving to a faster database",
  startedAt: "2026-12-11T08:40:00.000Z",
  endedAt: null,
  estimatedEnd: null,
  startedBy: "viewer-1",
  endedBy: null,
  createdAt: "2026-12-11T08:40:00.000Z",
  ...over,
});
const OPEN = {
  state: {
    phase: "OFF",
    reason: null,
    estimatedEnd: null,
    bypassSecret: null,
    bypassCookieToken: null,
  },
  bypassCookieToken: null,
  history: [],
};
const closed = (phase = "OFFLINE", row: object = {}) => ({
  state: {
    phase,
    reason: "Moving to a faster database",
    estimatedEnd: null,
    bypassSecret: SECRET,
    bypassCookieToken: COOKIE,
  },
  bypassCookieToken: COOKIE,
  history: [windowRow({ phase, ...row })],
});
const open = (status: unknown, routes: object = {}) => {
  serve({
    [API]: status,
    [`POST ${API}`]: {},
    [`PATCH ${API}`]: {},
    [`DELETE ${API}`]: {},
    ...routes,
  });
  renderConsole(<MaintenanceControls />, { path: "/maintenance" });
};
const start = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));

describe("the first line", () => {
  it("says the site is open, or since when, by whom and what people find", async () => {
    open(OPEN);
    expect(await screen.findByText("The site is open")).toBeInTheDocument();
    open(closed());
    expect(
      (await screen.findByText("The site is offline")).closest("output"),
    ).toHaveTextContent(/Since 11 Dec 2026, 2:10 pm IST, by you/);
    expect(
      screen.getByText(/Everyone sees a closed page, and every job stops/),
    ).toBeInTheDocument();
    expect(
      screen.getByText("People read: “Moving to a faster database”"),
    ).toBeInTheDocument();
  });

  it("never says a paused site can still be booked or paid on", async () => {
    open(closed("DEGRADED", { startedBy: "admin-2" }));
    expect(
      await screen.findByText(
        /can’t book, pay, cancel or join a call\. Refunds and payouts wait too/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "another admin" })).toHaveAttribute(
      "href",
      "/dashboard/admin/users/admin-2",
    );
  });

  it("offers no step while the state can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    open(reply(503, {}));
    expect(
      await screen.findByText("We couldn’t read if the site is open"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Take it|Pause|Open/ }),
    ).toBeNull();
    vi.restoreAllMocks();
  });
});

describe("the steps", () => {
  it("pause needs words of five letters, and sends them with the India end time", async () => {
    open(OPEN);
    await start("Pause booking and payments");
    const shown = await dialog();
    const go = shown.getByRole("button", { name: "Pause them" });
    type("What people read", "abcd");
    expect(go).toBeDisabled();
    type("What people read", "Back in an hour");
    type("When it should be over (India time)", "2026-12-20T10:00");
    await confirm("Pause them");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      method: "POST",
      url: API,
      body: {
        expected: { windowId: null, phase: "OFF" },
        phase: "DEGRADED",
        reason: "Back in an hour",
        estimatedEnd: "2026-12-20T04:30:00.000Z",
      },
    });
    await waitFor(() => expect(refreshBanner).toHaveBeenCalled());
  });

  it.each([
    ["Take it offline", OPEN, "POST"],
    ["Take it offline", closed("DEGRADED"), "PATCH"],
    ["Try the closing again", closed(), "PATCH"],
  ])(
    "%s sends nothing until OFFLINE is typed",
    async (name, status, method) => {
      open(status);
      await start(name);
      const shown = await dialog();
      expect(shown.getByRole("note")).toHaveTextContent(
        /until you open the site again/,
      );
      type("What people read", "Moving house");
      expect(
        shown.getByRole("button", { name: "Take it offline" }),
      ).toBeDisabled();
      expect(sent()).toEqual([]);
      type(/to confirm/, "OFFLINE");
      await confirm("Take it offline");
      await waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0]).toMatchObject({
        method,
        body: {
          phase: "OFFLINE",
          reason: "Moving house",
          confirm: "OFFLINE",
          expected:
            status === OPEN
              ? { windowId: null, phase: "OFF" }
              : { windowId: "w-1", phase: status.state.phase },
        },
      });
    },
  );

  it.each([
    [
      "Let people look around",
      "Let them in",
      { method: "PATCH", body: { phase: "DEGRADED" } },
    ],
    ["Open the site", "Open it", { method: "DELETE" }],
  ])("%s needs no word, only a reason", async (name, button, sends) => {
    open(closed());
    await start(name);
    await confirm(button);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject(sends);
    expect(sent()[0].body).not.toHaveProperty("confirm");
  });

  it("keeps the dialog with the refusal, and says when only a part of it worked", async () => {
    let answer: unknown = reply(409, { error: "Someone changed it first." });
    open(OPEN, { [`POST ${API}`]: () => answer });
    await start("Pause booking and payments");
    type("What people read", "Back in an hour");
    await confirm("Pause them");
    expect(
      await screen.findByText("Someone changed it first."),
    ).toBeInTheDocument();
    answer = { setupErrors: ["The banner did not update."] };
    await confirm("Pause them");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "The notice is up, but one part didn’t work",
          description: "The banner did not update.",
        }),
      ),
    );
  });
});

describe("when the site changes under an open step", () => {
  /** A step whose request is refused, after which the site reads as `after`. */
  async function refusedStep(
    before: unknown,
    after: unknown,
    [button, go, method]: [string, string, string],
  ) {
    let status = before;
    open(() => status, {
      [`${method} ${API}`]: () => {
        status = after;
        return reply(409, { error: "Another maintenance change is running" });
      },
    });
    await start(button);
    type("What people read", "Moving house");
    if (go === "Take it offline") type(/to confirm/, "OFFLINE");
    await confirm(go);
    return screen.findByText(/Another maintenance change is running/);
  }

  it("never turns closing an open site into closing a paused one", async () => {
    await refusedStep(OPEN, closed("DEGRADED", { id: "w-2" }), [
      "Take it offline",
      "Take it offline",
      "POST",
    ]);
    const shown = await dialog();
    expect(
      shown.getByText(/Booking and payments are paused now/),
    ).toBeInTheDocument();
    expect(shown.queryByRole("button", { name: "Take it offline" })).toBeNull();
    await confirm("Start again");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Open the site" })).toBeEnabled();
  });

  it("never acts on a window opened after the step was", async () => {
    await refusedStep(closed("DEGRADED"), closed("DEGRADED", { id: "w-2" }), [
      "Change the words",
      "Save it",
      "PATCH",
    ]);
    expect(
      (await dialog()).queryByRole("button", { name: "Save it" }),
    ).toBeNull();
  });

  it("keeps the refusal when the state can't be read afterwards, and offers no step", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refusal = await refusedStep(OPEN, reply(503, {}), [
      "Pause booking and payments",
      "Pause them",
      "POST",
    ]);
    expect(refusal).toHaveAttribute("role", "alert");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /Pause|Take it/ })).toBeNull();
    vi.restoreAllMocks();
  });
});

describe("cancelling the bookings people couldn't have", () => {
  const REMEDIATION = `${API}/booking-remediation`;
  const list = (token: string, ids: string[]) => ({
    token,
    appointmentIds: ids,
    confirmation: `CANCEL ${ids.length} BOOKINGS`,
    bookings: ids.map((id) => ({
      id,
      type: "CONSULTATION",
      startsAt: "2026-12-11T08:40:00.000Z",
      endsAt: "2026-12-11T09:40:00.000Z",
      sessions: 1,
      participants: ["Priya"],
      participantCount: 1,
    })),
  });

  it("can't start from a list that is being read again, nor from one read for other times", async () => {
    const { MaintenanceBookingRemediation } = await vi.importActual<
      typeof import("@/components/dashboard/MaintenanceBookingRemediation")
    >("@/components/dashboard/MaintenanceBookingRemediation");
    const answers: ((list: object) => void)[] = [];
    serve({
      [REMEDIATION]: { requests: [] },
      [`POST ${REMEDIATION}`]: () =>
        new Promise((resolve) => answers.push(resolve)),
    });
    renderConsole(<MaintenanceBookingRemediation windowId="w-1" />);
    type("From (India time)", "2026-12-11T14:00");
    type("Until", "2026-12-11T15:00");
    press("Show the bookings");
    await waitFor(() => expect(answers).toHaveLength(1));
    answers[0](list("t-1", ["a"]));
    const cancel = await screen.findByRole("button", {
      name: "Cancel 1 booking",
    });
    await waitFor(() => expect(cancel).toBeEnabled());

    press("Show the bookings");
    expect(cancel).toBeDisabled();
    await waitFor(() => expect(answers).toHaveLength(2));
    type("Until", "2026-12-11T16:00");
    answers[1](list("t-2", ["a", "b"]));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Show the bookings" }),
      ).toBeEnabled(),
    );
    expect(screen.queryByRole("button", { name: /^Cancel/ })).toBeNull();
  });
});

describe("getting past the closed page", () => {
  it("keeps the secret masked until Show, and copies it masked, sending nothing", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    open(closed());
    await screen.findByText("Get past the closed page");
    const page = () => document.body.textContent ?? "";
    expect(page()).not.toContain(SECRET);
    press("Copy header");
    press("Copy cookie");
    expect(writeText.mock.calls).toEqual([[SECRET], [COOKIE]]);
    expect(page()).not.toContain(SECRET);
    press("Show");
    expect(page()).toContain(`x-maintenance-bypass: ${SECRET}`);
    expect(page()).toContain(`maintenance_bypass=${COOKIE}`);
    press("Hide");
    expect(page()).not.toContain(SECRET);
    expect(sent()).toEqual([]);
  });
});

it("links each figure to the list that counts the same rows, and none where there is no such list", async () => {
  open(OPEN, {
    [`${API}/preflight`]: {
      activeCalls: 1,
      pendingPayments: 3,
      upcomingAppointments: 4,
      pendingPayouts: 2,
      openDisputes: 5,
      recommendation: "RISKY",
      warnings: [],
      checkedAt: "2026-12-11T08:30:00.000Z",
    },
  });
  await start("Look now");
  await screen.findByText("Wait if you can");
  for (const [count, path] of [
    ["3", "money/payments?status=PENDING"],
    ["2", "money/payouts?status=awaiting"],
    ["5", "money/disputes?state=needs_response"],
  ])
    expect(screen.getByRole("link", { name: count })).toHaveAttribute(
      "href",
      `/dashboard/admin/${path}`,
    );
  expect(screen.queryByRole("link", { name: "1" })).toBeNull();
  expect(reads(`${API}/preflight`)).toHaveLength(1);
});
