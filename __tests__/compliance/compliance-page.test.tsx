/**
 * The Compliance page after failed emails moved to System health: erasure
 * requests list when they were asked, who asked, why and their status, with
 * the status filter in the URL; a breach names the people it affected by
 * picking them, not by typing ids.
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
import * as React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { z } from "zod";

const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/compliance",
  useSearchParams: () => {
    const search = React.useSyncExternalStore(
      urlStore.subscribe,
      urlStore.snapshot,
    );
    return React.useMemo(() => new URLSearchParams(search), [search]);
  },
}));
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    listeners.forEach((listener) => listener());
  },
}));

import { CompliancePageClient } from "@/app/dashboard/(backoffice)/[tree]/compliance/CompliancePageClient";
import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { registerReauthHandler } from "@/lib/auth/reauth-client";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";

const USER_ID = "0198c0de-0000-7000-8000-000000000001";

const ERASURE = {
  id: "er-1",
  status: "PENDING",
  requestedAt: "2026-12-01T08:40:00.000Z",
  completedAt: null,
  reason: "I no longer use the service",
  processAfter: null as string | null,
  openedFor: null as "locked-out" | "unused" | null,
  warning: null as object | null,
  staffOpened: null as object | null,
  notes: null as string | null,
  owedSteps: [],
  selfService: false,
  user: { id: USER_ID, name: "Olivia Rao", email: "olivia@example.test" },
};

const mockFetch = vi.fn();
const gets = () =>
  mockFetch.mock.calls
    .filter(([, init]) => !init?.method)
    .map(([url]) => String(url));
const posts = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(init.body) }));

function renderPage(search = "", erasure: object = ERASURE) {
  window.history.replaceState(null, "", `/dashboard/admin/compliance${search}`);
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url);
    const answer = () => {
      if (init?.method) return {};
      if (path.startsWith("/api/backoffice/lookup")) {
        return {
          results: [
            {
              kind: "person",
              id: USER_ID,
              title: "Olivia Rao",
              detail: "olivia@example.test",
              href: `/dashboard/admin/users/${USER_ID}`,
            },
          ],
        };
      }
      if (path.startsWith("/api/admin/erasure-requests")) {
        return { data: [erasure], total: 1, page: 1, pageSize: 20 };
      }
      return { data: [], total: 0, page: 1, pageSize: 20 };
    };
    return { ok: true, json: async () => answer() };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={{
          tree: "admin",
          basePath: "/dashboard/admin",
          role: "ADMIN",
          audience: "ADMIN",
        }}
        viewerId="admin-1"
      >
        <CompliancePageClient />
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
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
beforeEach(() => mockFetch.mockReset());
afterEach(cleanup);

describe("tabs", () => {
  it("are erase requests, breaches and the complaints report; failed emails are not here", async () => {
    renderPage("?tab=emails");

    expect(
      within(screen.getByRole("navigation", { name: "Sections" }))
        .getAllByRole("link")
        .map((tab) => tab.textContent),
    ).toEqual(["Erase requests", "Breaches", "Complaints report"]);
    // The old tab's URL falls back to the first tab and reads no email list.
    await screen.findByText("Olivia Rao wants their data erased");
    expect(gets().some((url) => url.includes("failed-emails"))).toBe(false);
    expect(document.body.textContent).not.toMatch(/dead.?letter/i);
  });
});

describe("erasure requests", () => {
  it("list who asked, when, why and the status, with our own target and no legal deadline", async () => {
    renderPage();
    const row = within(
      (await screen.findByText("Olivia Rao wants their data erased")).closest(
        "li",
      ) as HTMLElement,
    );
    expect(row.getByText("1 Dec 2026, 2:10 pm IST")).toBeTruthy();
    expect(row.getByText("“I no longer use the service”")).toBeTruthy();
    expect(row.getByText("Pending")).toBeTruthy();
    expect(
      row
        .getByRole("link", { name: "olivia@example.test" })
        .getAttribute("href"),
    ).toBe(`/dashboard/admin/users/${USER_ID}`);
    // The 30 days are our own decision; no law sets a date, so the row must not claim one.
    expect(row.getByText(/our own target/i)).toHaveTextContent(
      "31 Dec 2026, 2:10 pm IST",
    );
    expect(document.body.textContent).not.toMatch(/due by|deadline/i);
    // The existing actions are still on an open request.
    expect(row.getByRole("button", { name: "Erase" })).toBeTruthy();
    expect(row.getByRole("button", { name: "Refuse" })).toBeTruthy();
  });

  it("opens on the open requests and keeps a picked status in the URL", async () => {
    renderPage();
    await waitFor(() =>
      expect(gets()).toContain(
        "/api/admin/erasure-requests?open=1&page=1&limit=20",
      ),
    );

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Status" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Completed" }));

    await waitFor(() =>
      expect(window.location.search).toBe("?status=COMPLETED"),
    );
    await waitFor(() =>
      expect(gets()).toContain(
        "/api/admin/erasure-requests?status=COMPLETED&page=1&limit=20",
      ),
    );
  });

  it("reads the status and the page from the URL it is opened with", async () => {
    renderPage("?status=all&page=2");
    await waitFor(() =>
      expect(gets()).toContain("/api/admin/erasure-requests?page=2&limit=20"),
    );
  });
});

it("a request its owner took back says when and offers no decision", async () => {
  renderPage("?status=WITHDRAWN", {
    ...ERASURE,
    status: "WITHDRAWN",
    completedAt: "2026-12-02T08:40:00.000Z",
  });
  const row = within(
    (await screen.findByText("Olivia Rao wants their data erased")).closest(
      "li",
    ) as HTMLElement,
  );
  expect(row.getByText("Withdrawn")).toBeTruthy();
  expect(row.getByText(/Taken back by the account holder/)).toHaveTextContent(
    "2 Dec 2026, 2:10 pm IST",
  );
  expect(row.queryByText(/our own target/i)).toBeNull();
  expect(row.queryByRole("button")).toBeNull();
});

const STAFF_OPENED = {
  requestId: ERASURE.id,
  userId: "u-1",
  openedAt: "2026-12-01T08:40:00.000Z",
  openedBy: "Meera Iyer",
  openedByYou: true,
  reason: "Lost the phone and the mailbox",
  byCallAlone: false,
  mail: "sent",
  startsAt: "2026-12-08T08:40:00.000Z",
  needsAgreement: false,
  agreedAt: null,
};

it("says on the request and before erasing that the holder could not be told", async () => {
  renderPage("", {
    ...ERASURE,
    processAfter: "2026-12-08T08:40:00.000Z",
    openedFor: "locked-out",
    staffOpened: {
      ...STAFF_OPENED,
      mail: "unreachable",
      needsAgreement: true,
      agreedAt: "2026-12-09T08:40:00.000Z",
    },
  });
  expect(await screen.findByText(/could not be told/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Erase" }));
  expect(await screen.findByRole("dialog")).toHaveTextContent(
    /could not be told/,
  );
});

it.each([
  ["our mail has not left us", { mail: "unsent", startsAt: null }],
  ["a colleague has not agreed", { needsAgreement: true }],
])("offers no erasure while %s", async (_why, over) => {
  renderPage("", {
    ...ERASURE,
    processAfter: "2026-12-08T08:40:00.000Z",
    openedFor: "locked-out",
    staffOpened: { ...STAFF_OPENED, ...over },
  });
  expect(await screen.findByRole("button", { name: "Refuse" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Erase" })).toBeNull();
});

it("says why the clean-up closed a request", async () => {
  renderPage("?status=WITHDRAWN", {
    ...ERASURE,
    status: "WITHDRAWN",
    completedAt: "2026-12-02T08:40:00.000Z",
    openedFor: "unused",
    notes: "Not erased: the warning reached nobody, it bounced",
  });
  expect(await screen.findByText(/the warning reached nobody/)).toBeTruthy();
  expect(screen.queryByText(/Taken back by the account holder/)).toBeNull();
});

it("a request support opened can be refused, and erased only once its waiting days are over", async () => {
  const at = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString();
  renderPage("", {
    ...ERASURE,
    processAfter: at(3),
    openedFor: "locked-out",
    staffOpened: { ...STAFF_OPENED, startsAt: at(3) },
  });
  await screen.findByText(/Opened by support; can start after/);
  // The waiting days are part of the 30, which count from the opening day.
  expect(screen.getByText(/our own target/i)).toHaveTextContent(
    "31 Dec 2026, 2:10 pm IST",
  );
  expect(screen.getByRole("button", { name: "Refuse" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Erase" })).toBeNull();
  cleanup();

  renderPage("", {
    ...ERASURE,
    processAfter: at(-1),
    openedFor: "locked-out",
    staffOpened: { ...STAFF_OPENED, startsAt: at(-1) },
  });
  expect(await screen.findByRole("button", { name: "Erase" })).toBeTruthy();
  cleanup();

  renderPage("", { ...ERASURE, processAfter: at(-1), openedFor: "unused" });
  await screen.findByText(/it is erased by itself after/);
  expect(screen.queryByRole("button", { name: "Erase" })).toBeNull();
});

describe("deciding an erasure request", () => {
  async function openDialog(button: "Erase" | "Refuse") {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: button }));
    return within(await screen.findByRole("dialog"));
  }

  it("says what is erased, what is kept and that it can't be undone, and sends a body the door accepts", async () => {
    const dialog = await openDialog("Erase");
    expect(dialog.getByText(/can't be undone/)).toBeTruthy();
    expect(dialog.getByText("Erased")).toBeTruthy();
    expect(dialog.getByText("Kept, without their name")).toBeTruthy();
    expect(dialog.getByText("Kept, with their name and email")).toBeTruthy();

    const erase = dialog.getByRole("button", { name: "Erase" });
    fireEvent.change(dialog.getByLabelText(/^Reason/), {
      target: { value: "Asked for by the account holder" },
    });
    expect(erase).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/to confirm$/), {
      target: { value: "ERASE" },
    });
    fireEvent.click(erase);

    await waitFor(() => expect(posts()).toHaveLength(1));
    const [{ url, body }] = posts();
    expect(url).toBe("/api/admin/erasure-requests/er-1/process");
    const accepted = z.strictObject({
      ...requiredConfirmShape("ERASE"),
      reason: opsReasonSchema,
    });
    expect(accepted.parse(body)).toEqual({
      reason: "Asked for by the account holder",
      confirm: "ERASE",
    });
  });

  it("asks for a fresh sign-in when the door does, and sends the same body again", async () => {
    const dialog = await openDialog("Erase");
    const listed = mockFetch.getMockImplementation();
    let refused = false;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST" || refused) return listed?.(url, init);
      refused = true;
      const refusal = { code: "REAUTH_REQUIRED", error: "Confirm it's you." };
      const json = async () => refusal;
      return { ok: false, status: 403, json, clone: () => ({ json }) };
    });
    const reauthenticate = vi.fn(async () => true);
    registerReauthHandler(reauthenticate);

    fireEvent.change(dialog.getByLabelText(/^Reason/), {
      target: { value: "Asked for by the account holder" },
    });
    fireEvent.change(dialog.getByLabelText(/to confirm$/), {
      target: { value: "ERASE" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Erase" }));

    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(reauthenticate).toHaveBeenCalledTimes(1);
    expect(posts()[1].body).toEqual(posts()[0].body);
    registerReauthHandler(null);
  });

  it("sends a refusal with its reason", async () => {
    const dialog = await openDialog("Refuse");
    fireEvent.change(
      dialog.getByLabelText(
        "Lawful ground for refusing, without personal details",
      ),
      {
        target: { value: "Open dispute" },
      },
    );
    fireEvent.click(dialog.getByRole("button", { name: "Refuse" }));
    await waitFor(() =>
      expect(posts()).toEqual([
        {
          url: "/api/admin/erasure-requests/er-1/reject",
          body: { reason: "Open dispute" },
        },
      ]),
    );
  });
});

describe("breach intake", () => {
  it("picks the affected people by name and posts their ids", async () => {
    renderPage("?tab=breaches");
    fireEvent.click(
      await screen.findByRole("button", { name: "Report a breach" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText(/user ids/i)).toBeNull();

    const picker = within(dialog).getByRole("combobox", {
      name: "Affected people",
    });
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: "olivia" } });
    fireEvent.mouseDown(await within(dialog).findByRole("option"));
    expect(
      within(
        within(dialog).getByRole("list", { name: "Affected people chosen" }),
      ).getByText("Olivia Rao"),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Now" }));
    fireEvent.change(within(dialog).getByLabelText("Root cause"), {
      target: { value: "A misconfigured export bucket" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Record breach" }),
    );

    await waitFor(() => expect(posts()).toHaveLength(1));
    const [{ url, body }] = posts();
    expect(url).toBe("/api/admin/data-breaches");
    expect(body).toMatchObject({
      affectedUserIds: [USER_ID],
      rootCause: "A misconfigured export bucket",
    });
    expect(typeof body.detectedAt).toBe("string");
  });

  /** Opens the intake dialog with the time and the root cause filled in. */
  async function openIntake() {
    renderPage("?tab=breaches");
    fireEvent.click(
      await screen.findByRole("button", { name: "Report a breach" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Now" }));
    fireEvent.change(within(dialog).getByLabelText("Root cause"), {
      target: { value: "A misconfigured export bucket" },
    });
    return within(dialog);
  }

  async function pickOlivia(dialog: ReturnType<typeof within>) {
    const picker = dialog.getByRole("combobox", { name: "Affected people" });
    fireEvent.focus(picker);
    fireEvent.change(picker, { target: { value: "olivia" } });
    fireEvent.mouseDown(await dialog.findByRole("option"));
  }

  function paste(dialog: ReturnType<typeof within>, text: string) {
    if (!dialog.queryByLabelText("User ids")) {
      fireEvent.click(
        dialog.getByRole("button", { name: "Paste ids for many people" }),
      );
    }
    fireEvent.change(dialog.getByLabelText("User ids"), {
      target: { value: text },
    });
  }

  const record = (dialog: ReturnType<typeof within>) =>
    fireEvent.click(dialog.getByRole("button", { name: "Record breach" }));

  const UUID = "0198C0DE-7A1B-7C2D-8E3F-0123456789AB";
  const UUID_B = "0198c0de-0000-7000-8000-00000000000b";
  const UUID_C = "0198c0de-0000-7000-8000-00000000000c";
  // Shapes that named a user before row ids were uuids: no longer ids.
  const CUID = "cm9pendpayout3344ccddeeff";
  const AUTH_ID = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";

  it("keeps the paste box closed until it is asked for", async () => {
    const dialog = await openIntake();

    expect(dialog.queryByLabelText("User ids")).toBeNull();
    expect(
      dialog.getByRole("button", { name: "Paste ids for many people" }),
    ).toBeTruthy();
  });

  it("sends pasted ids and picked people together, in the body the id box used to send", async () => {
    const dialog = await openIntake();
    await pickOlivia(dialog);
    // One per line and comma-separated, with a uuid typed in capitals.
    paste(dialog, `${UUID}\n${UUID_B}, ${UUID_C}`);

    expect(dialog.getByText("3 valid ids.")).toBeTruthy();
    expect(
      dialog.getByText("4 people will be recorded as affected."),
    ).toBeTruthy();
    record(dialog);

    await waitFor(() => expect(posts()).toHaveLength(1));
    const [{ url, body }] = posts();
    expect(url).toBe("/api/admin/data-breaches");
    expect(Object.keys(body).sort()).toEqual([
      "affectedUserIds",
      "detectedAt",
      "rootCause",
    ]);
    expect(body.affectedUserIds).toEqual([
      USER_ID,
      UUID.toLowerCase(),
      UUID_B,
      UUID_C,
    ]);
    expect(body.rootCause).toBe("A misconfigured export bucket");
  });

  it("names an entry that is not a user id and sends nothing until it is fixed", async () => {
    const dialog = await openIntake();
    paste(
      dialog,
      `${UUID_B}\nnot-an-id\nolivia@example.test\n${CUID}\n${AUTH_ID}`,
    );

    expect(dialog.getByText("1 valid id.")).toBeTruthy();
    const problem = within(dialog.getByRole("alert"));
    expect(problem.getByText(/4 entries are not a user id/)).toBeTruthy();
    expect(
      problem.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual(["not-an-id", "olivia@example.test", CUID, AUTH_ID]);

    record(dialog);
    expect(
      await dialog.findByText(
        "Fix or remove the pasted entries that are not user ids.",
      ),
    ).toBeTruthy();
    expect(posts()).toEqual([]);

    paste(dialog, `${UUID_B}\n${UUID_C}`);
    expect(dialog.queryByText(/not a user id/)).toBeNull();
    record(dialog);

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body.affectedUserIds).toEqual([UUID_B, UUID_C]);
    expect(JSON.stringify(posts()[0].body)).not.toContain("not-an-id");
  });

  it("counts a person once when they are picked and pasted, or pasted twice", async () => {
    const dialog = await openIntake();
    await pickOlivia(dialog);
    paste(
      dialog,
      `${USER_ID}\n${UUID_B}\n${UUID_B}, ${UUID}, ${UUID.toLowerCase()}`,
    );

    expect(
      dialog.getByText("3 valid ids, 1 already picked above and counted once."),
    ).toBeTruthy();
    expect(
      dialog.getByText("3 people will be recorded as affected."),
    ).toBeTruthy();
    record(dialog);

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body.affectedUserIds).toEqual([
      USER_ID,
      UUID_B,
      UUID.toLowerCase(),
    ]);
  });

  it("refuses to record a breach with no one picked", async () => {
    renderPage("?tab=breaches");
    fireEvent.click(
      await screen.findByRole("button", { name: "Report a breach" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Now" }));
    fireEvent.change(within(dialog).getByLabelText("Root cause"), {
      target: { value: "A misconfigured export bucket" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Record breach" }),
    );

    expect(
      await within(dialog).findByText("Add at least one affected person."),
    ).toBeTruthy();
    expect(posts()).toEqual([]);
  });
});
