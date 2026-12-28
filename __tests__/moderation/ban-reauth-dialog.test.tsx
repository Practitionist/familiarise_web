/**
 * A ban with an old sign-in, through the real "Confirm it's you" dialog on top of the open
 * ban dialog: signing in sends the same ban again, and closing it changes nothing.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/moderation/reports/x",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../lib/auth-client", () => ({
  authClient: {},
  useSession: () => ({ data: { user: { id: "op-1", role: "ADMIN" } } }),
}));

import { ReauthProvider } from "../../components/auth/ReauthDialog";
import { ReportDecision } from "../../components/dashboard/backoffice/moderation/ReportDecision";
import {
  REPORT_ID,
  detailBody,
  listReport,
  ok,
  reportsPage,
} from "../fixtures/moderation-reports";
import { reauthRequired } from "../fixtures/stale-sign-in";

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const originalFetch = global.fetch;
let signedIn = false;
/** Every ban the page sent, the refused ones included. */
let bans: unknown[] = [];

beforeEach(() => {
  signedIn = false;
  bans = [];
  global.fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/user/reauthenticate") {
      signedIn = true;
      return ok({ ok: true });
    }
    if (init?.method) {
      bans.push(JSON.parse(String(init.body)));
      return signedIn ? ok({}) : reauthRequired();
    }
    if (url.endsWith("/cancel-impact")) return ok({ booked: 1, hosted: 2 });
    if (url.startsWith("/api/staff/moderation/reports?"))
      return ok(reportsPage([listReport()]));
    return ok(detailBody());
  }) as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
});

const type = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });

/** Types a whole ban and sends it; resolves once the sign-in dialog is on top. */
async function sendBan() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ReportDecision reportId={REPORT_ID} />
      <ReauthProvider />
    </QueryClientProvider>,
  );
  await screen.findByRole("radiogroup", { name: "Decision" });
  fireEvent.click(
    screen.getByRole("radio", { name: /^Suspend or ban the author/ }),
  );
  type(screen.getByRole("textbox", { name: "Why" }), "Threatened the expert");
  fireEvent.click(screen.getByRole("button", { name: "Decide" }));
  const ban = within(await screen.findByRole("dialog"));
  fireEvent.click(ban.getByRole("radio", { name: /^Ban/ }));
  type(ban.getByLabelText(/to confirm/), "CANCEL");
  fireEvent.click(ban.getByRole("button", { name: "Ban account" }));
  const signIn = await screen.findByRole("dialog", {
    name: "Confirm it's you",
  });
  // On screen is not yet on top: until Radix has re-rendered it as the top layer and run
  // its effects, Escape still goes to the ban dialog underneath. Typing runs the effects.
  await waitFor(() => expect(signIn).toHaveStyle({ pointerEvents: "auto" }));
  type(within(signIn).getByLabelText("Password"), "a password");
  return signIn;
}

it("signing in on top of the ban dialog sends the same ban again and closes both", async () => {
  const signIn = within(await sendBan());

  type(signIn.getByLabelText("Authenticator code"), "123456");
  fireEvent.click(signIn.getByRole("button", { name: "Continue" }));

  await waitFor(() => expect(bans).toHaveLength(2));
  expect(bans[0]).toMatchObject({
    actionType: "USER_BANNED",
    confirm: "CANCEL",
  });
  expect(bans[1]).toEqual(bans[0]);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it.each([
  [
    "Cancel",
    (signIn: HTMLElement) =>
      fireEvent.click(within(signIn).getByRole("button", { name: "Cancel" })),
  ],
  [
    "Escape",
    (signIn: HTMLElement) => fireEvent.keyDown(signIn, { key: "Escape" }),
  ],
])(
  "closing the sign-in with %s bans nobody and keeps the typed word",
  async (_how, close) => {
    close(await sendBan());

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Confirm it's you" }),
      ).toBeNull(),
    );
    const ban = within(screen.getByRole("dialog"));
    expect(ban.getByLabelText(/to confirm/)).toHaveValue("CANCEL");
    await waitFor(() =>
      expect(ban.getByRole("button", { name: "Ban account" })).toBeEnabled(),
    );
    expect(bans).toHaveLength(1);
  },
);
