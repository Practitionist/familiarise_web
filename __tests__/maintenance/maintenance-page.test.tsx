/**
 * The maintenance page: one line of state first, the bypass secret masked
 * until Show, and each preflight figure linked to the list that counts the
 * same rows where there is one. Start and End still need the reason typed.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

vi.mock("@/providers/MaintenanceProvider", () => ({
  useMaintenanceState: () => ({ refresh: vi.fn(async () => undefined) }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/components/dashboard/MaintenanceBookingRemediation", () => ({
  MaintenanceBookingRemediation: () => null,
}));

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import MaintenanceControls from "@/components/dashboard/MaintenanceControls";

const SECRET = "s3cr3t-bypass-token";
const COOKIE = "signed.cookie.value";

const windowRow = (over: Record<string, unknown> = {}) => ({
  id: "w-1",
  phase: "OFFLINE",
  reason: "Database migration",
  startedAt: "2026-12-11T08:40:00.000Z",
  endedAt: null,
  estimatedEnd: null,
  startedBy: "admin-1",
  endedBy: null,
  createdAt: "2026-12-11T08:40:00.000Z",
  ...over,
});

const live = {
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

const offline = (startedBy: string | null = "admin-1") => ({
  state: {
    phase: "OFFLINE",
    reason: "Database migration",
    estimatedEnd: null,
    bypassSecret: SECRET,
    bypassCookieToken: COOKIE,
  },
  bypassCookieToken: COOKIE,
  history: [windowRow({ startedBy })],
});

const preflight = {
  activeCalls: 1,
  pendingPayments: 3,
  upcomingAppointments: 4,
  pendingPayouts: 2,
  openDisputes: 5,
  recommendation: "RISKY",
  warnings: ["3 pending payment(s) in flight"],
  checkedAt: "2026-12-11T08:30:00.000Z",
};

const mockFetch = vi.fn();
const sent = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method)
    .map(([url, init]) => ({
      url: String(url),
      method: init.method,
      body: JSON.parse(init.body),
    }));

function renderPage(status: unknown) {
  mockFetch.mockImplementation(async function (
    url: string,
    init?: RequestInit,
  ) {
    return {
      ok: true,
      json: async () => {
        if (init?.method) return {};
        return String(url).endsWith("/preflight") ? preflight : status;
      },
    };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  return render(
    <BackofficeCapabilityProvider
      value={{
        tree: "admin",
        basePath: "/dashboard/admin",
        role: "ADMIN",
        audience: "ADMIN",
      }}
      viewerId="admin-1"
    >
      <MaintenanceControls />
    </BackofficeCapabilityProvider>,
  );
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => mockFetch.mockReset());
afterEach(cleanup);

/** The page's first line, once the status has loaded. */
async function stateLine(): Promise<HTMLElement> {
  const text = await screen.findByText(/Maintenance has been on/);
  const line = text.closest("output");
  if (!(line instanceof HTMLElement)) throw new Error("no state line");
  return line;
}

describe("the state line", () => {
  it("says the site is live when maintenance is off", async () => {
    renderPage(live);

    expect(await screen.findByText("The site is live.")).toBeTruthy();
    expect(screen.queryByText(/Maintenance has been on/)).toBeNull();
    expect(screen.queryByText("Bypass access")).toBeNull();
  });

  it("starts at the page's left edge, under its title, not in a centred column", async () => {
    renderPage(live);
    const column = (await screen.findByText("The site is live.")).closest(
      ".max-w-4xl",
    );
    expect(column).not.toBeNull();
    expect(column).not.toHaveClass("mx-auto");
  });

  it("says since when, by whom and what learners see while it is on", async () => {
    renderPage(offline());

    const line = await stateLine();
    expect(line.textContent).toContain(
      "Maintenance has been on since 11 Dec 2026, 2:10 pm IST (started by you). Learners see the maintenance page.",
    );
    expect(screen.queryByText("The site is live.")).toBeNull();
  });

  it("links to the other operator's account when someone else started it", async () => {
    renderPage(offline("admin-2"));

    const link = await screen.findByRole("link", { name: "another admin" });
    expect(link.getAttribute("href")).toBe("/dashboard/admin/users/admin-2");
    expect(screen.queryByText(/started by you/)).toBeNull();
  });

  it("says a degraded site stays open", async () => {
    const status = offline();
    status.state.phase = "DEGRADED";
    status.history[0].phase = "DEGRADED";
    renderPage(status);

    const line = await stateLine();
    expect(line.textContent).toContain(
      "Learners see a warning banner and the site stays open.",
    );
  });
});

describe("the bypass secret", () => {
  it("is masked until Show is pressed, and Hide masks it again", async () => {
    renderPage(offline());
    await screen.findByText("Bypass access");

    expect(document.body.textContent).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(COOKIE);

    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(document.body.textContent).toContain(
      `x-maintenance-bypass: ${SECRET}`,
    );
    expect(document.body.textContent).toContain(`maintenance_bypass=${COOKIE}`);

    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it("copies the value while it stays masked", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderPage(offline());
    await screen.findByText("Bypass access");

    fireEvent.click(screen.getByRole("button", { name: "Copy header" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy cookie" }));

    expect(writeText.mock.calls).toEqual([[SECRET], [COOKIE]]);
    expect(document.body.textContent).not.toContain(SECRET);
    // Showing or copying is this page alone: nothing is sent.
    expect(sent()).toEqual([]);
  });
});

describe("the preflight figures", () => {
  it("link to the list that counts the same rows, and stay plain where there is none", async () => {
    renderPage(live);
    fireEvent.click(await screen.findByRole("button", { name: /Run check/ }));
    await screen.findByText("Risky");

    const hrefOf = (label: string) => {
      const figure = screen.getByText(label).parentElement;
      if (!figure) throw new Error(`no figure for ${label}`);
      return within(figure).queryByRole("link")?.getAttribute("href") ?? null;
    };
    expect(hrefOf("Pending payments")).toBe(
      "/dashboard/admin/money/payments?status=PENDING",
    );
    expect(hrefOf("Pending payouts")).toBe(
      "/dashboard/admin/money/payouts?status=awaiting",
    );
    expect(hrefOf("Disputes needing a response")).toBe(
      "/dashboard/admin/money/disputes?state=needs_response",
    );
    expect(hrefOf("Active calls")).toBeNull();
    expect(hrefOf("Sessions in the next 4 hours")).toBeNull();
    expect(
      within(screen.getByText("Pending payments").parentElement!).getByText(
        "3",
      ),
    ).toBeTruthy();
  });
});

describe("the reason before a change", () => {
  it("keeps Start off until five characters are typed, then sends it with the phase", async () => {
    renderPage(live);
    const start = await screen.findByRole("button", {
      name: "Start degraded mode",
    });
    expect(start).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Start offline mode" }),
    ).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/^Reason/), {
      target: { value: "abcd" },
    });
    expect(start).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/^Reason/), {
      target: { value: "Database migration" },
    });
    expect(start).toBeEnabled();

    fireEvent.click(start);
    await waitFor(() =>
      expect(sent()).toEqual([
        {
          url: "/api/admin/maintenance",
          method: "POST",
          body: { phase: "DEGRADED", reason: "Database migration" },
        },
      ]),
    );
  });

  it("takes the site offline only after OFFLINE is typed, with a warning, and sends the word", async () => {
    renderPage(live);
    fireEvent.change(await screen.findByLabelText(/^Reason/), {
      target: { value: "Database migration" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start offline mode" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("note")).toHaveTextContent(
      /until you end maintenance/,
    );
    const go = within(dialog).getByRole("button", { name: "Go offline" });
    expect(go).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
      target: { value: "OFFLINE" },
    });
    fireEvent.click(go);
    await waitFor(() =>
      expect(sent()).toEqual([
        {
          url: "/api/admin/maintenance",
          method: "POST",
          body: {
            phase: "OFFLINE",
            reason: "Database migration",
            confirm: "OFFLINE",
          },
        },
      ]),
    );
  });

  it("retries offline setup only through the typed OFFLINE dialog; the hook adds no word itself", async () => {
    renderPage(offline());
    fireEvent.click(
      await screen.findByRole("button", { name: "Retry offline setup" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(sent()).toEqual([]);
    const go = within(dialog).getByRole("button", { name: "Go offline" });
    expect(go).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
      target: { value: "OFFLINE" },
    });
    fireEvent.click(go);
    await waitFor(() =>
      expect(sent()).toEqual([
        expect.objectContaining({
          method: "PATCH",
          body: expect.objectContaining({
            phase: "OFFLINE",
            confirm: "OFFLINE",
          }),
        }),
      ]),
    );
  });

  it("downgrades to degraded without any typed word", async () => {
    renderPage(offline());
    fireEvent.click(
      await screen.findByRole("button", { name: "Downgrade to degraded" }),
    );
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).not.toHaveProperty("confirm");
  });

  it("keeps End off until the reason is there, then sends it", async () => {
    const status = offline();
    status.state.reason = "";
    renderPage(status);
    const end = await screen.findByRole("button", { name: "End maintenance" });
    expect(end).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/^Reason/), {
      target: { value: "Migration finished" },
    });
    expect(end).toBeEnabled();
    fireEvent.click(end);

    await waitFor(() =>
      expect(sent()).toEqual([
        {
          url: "/api/admin/maintenance",
          method: "DELETE",
          body: { reason: "Migration finished" },
        },
      ]),
    );
  });
});

describe("the history", () => {
  it("is a table of windows with India times", async () => {
    renderPage(offline());

    const table = await screen.findByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toEqual(["Phase", "Reason", "Started", "Ended"]);
    expect(within(table).getByText("11 Dec 2026, 2:10 pm IST")).toBeTruthy();
    expect(within(table).getByText("Offline")).toBeTruthy();
  });
});
