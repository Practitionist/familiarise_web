/**
 * Renders a back-office screen as one viewer, with each API path answered from
 * a table, and keeps what the screen sent. Import it before the screen: its
 * module mocks have to be in place first.
 */
import { afterEach, beforeEach, expect, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";

const shared = vi.hoisted(() => ({
  toast: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: shared.push,
    replace: vi.fn(),
    refresh: shared.refresh,
  }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: shared.toast }),
}));
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: shared.toast }),
}));
// The re-sign-in around a door is its own suite's; here the door's request goes straight out.
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (url: string, init?: RequestInit) => fetch(url, init),
}));

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";

import { VIEW_ID_HEADER } from "@/lib/backoffice/payment-view-request";
import { makeQueryClient } from "@/providers/ReactQueryProvider";

export const { toast, push, refresh } = shared;

interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}
type Answer = unknown | ((url: URL, init?: RequestInit) => unknown);

const REPLY = Symbol("reply");
/** An answer other than 200. */
export const reply = (
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) => ({ [REPLY]: { status, body, headers } satisfies Reply });
/** A refusal as every console route sends one. */
export const refusal = (code: string, error: string, status = 409) =>
  reply(status, { code, error });

interface Sent {
  method: string;
  url: string;
  body: Record<string, unknown>;
}
let requests: Sent[] = [];

/** What the screen wrote: every request that was not a read. */
export const sent = () => requests.filter((r) => r.method !== "GET");
/** The reads of one path, oldest first. */
export const reads = (path: string) =>
  requests
    .filter((r) => r.method === "GET" && r.url.split("?")[0] === path)
    .map((r) => new URL(r.url, "http://app.test"));

/** Answers by path; "POST /path" answers only that method, and an unknown path is a 404. */
export function serve(routes: Record<string, Answer>) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.test");
    const method = init?.method ?? "GET";
    const text = typeof init?.body === "string" ? init.body : "{}";
    requests.push({
      method,
      url: String(input),
      body: JSON.parse(text) as Record<string, unknown>,
    });
    const answer =
      routes[`${method} ${url.pathname}`] ??
      (method === "GET" ? routes[url.pathname] : undefined);
    const value: unknown =
      typeof answer === "function" ? await answer(url, init) : answer;
    if (value === undefined) return new Response("{}", { status: 404 });
    const special =
      typeof value === "object" && value !== null && REPLY in value
        ? (value as { [REPLY]: Reply })[REPLY]
        : null;
    return new Response(JSON.stringify(special ? special.body : value), {
      status: special?.status ?? 200,
      headers: special?.headers,
    });
  }) as typeof fetch;
}

/** Renders `ui` at `path`, inside the admin tree unless `role` says STAFF. */
export function renderConsole(
  ui: ReactElement,
  {
    path = "",
    role = "ADMIN",
    tree = role === "ADMIN" ? "admin" : "staff",
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  }: {
    path?: string;
    /** One client for several visits, as one browser tab keeps it. */
    client?: QueryClient;
    role?: "ADMIN" | "STAFF";
    tree?: "admin" | "staff";
  } = {},
) {
  const basePath = `/dashboard/${tree}` as const;
  window.history.replaceState(null, "", `${basePath}${path}`);
  return render(
    <QueryClientProvider client={client}>
      <BackofficeCapabilityProvider
        value={{
          tree,
          basePath,
          role,
          audience: tree === "admin" ? "ADMIN" : "STAFF",
        }}
        viewerId="viewer-1"
      >
        {ui}
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

/** Opens a screen three times with the app's own cache between the visits: each open must read `path`, as one of its own. */
export async function readsEachOpen(
  ui: ReactElement,
  path: string,
  answer: unknown,
) {
  serve({ [path]: answer });
  const client = makeQueryClient();
  const opens = () =>
    vi.mocked(fetch).mock.calls.flatMap(([url, init]) => {
      const id = new Headers(init?.headers).get(VIEW_ID_HEADER);
      return id && String(url).split("?")[0] === path ? [id] : [];
    });
  for (const visit of [1, 2, 3]) {
    const open = renderConsole(ui, { client, path: "/x?q=r%40x.test" });
    await waitFor(() => expect(new Set(opens()).size).toBe(visit));
    // The answer is in the cache, as it is when somebody comes back.
    await waitFor(() =>
      expect(
        client.getQueryCache().findAll({ predicate: (q) => !!q.state.data }),
      ).not.toHaveLength(0),
    );
    open.unmount();
  }
  expect(opens()).toHaveLength(3);
  client.clear();
}

/** The open dialog or drawer. */
export const dialog = async () => within(await screen.findByRole("dialog"));
export const press = (name: string | RegExp, scope = within(document.body)) =>
  fireEvent.click(scope.getByRole("button", { name }));
export const type = (
  label: string | RegExp,
  value: string,
  scope = within(document.body),
) => fireEvent.change(scope.getByLabelText(label), { target: { value } });
/** Presses a confirm button once the dialog lets it be pressed. */
export async function confirm(name: string | RegExp) {
  const button = (await dialog()).getByRole("button", { name });
  await waitFor(() => {
    if (button.hasAttribute("disabled")) throw new Error(`${name} is off`);
  });
  fireEvent.click(button);
}
/** What the row holding `text` offers. */
export const row = async (text: string | RegExp) => {
  const item = (await screen.findAllByText(text))
    .map((node) => node.closest("li"))
    .find((li) => li !== null);
  if (!item) throw new Error(`no row holds ${text}`);
  return within(item);
};

const originalFetch = global.fetch;
beforeEach(() => {
  shared.toast.mockReset();
  shared.push.mockReset();
  shared.refresh.mockReset();
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  global.fetch = originalFetch;
});

/** Every link to one person's money, or to the person, passes on the case this screen was opened for. */
export function expectLinksToKeepCase(caseId: string, atLeast: number) {
  const links = [...document.querySelectorAll("a")]
    .map((a) => a.getAttribute("href") ?? "")
    .filter((href) =>
      /^\/dashboard\/\w+\/(users\/|payments\/|disputes\/|payouts\/|trace\?|money\/payouts\?)/.test(
        href,
      ),
    );
  expect(links.length).toBeGreaterThanOrEqual(atLeast);
  expect(
    links.filter(
      (href) => new URLSearchParams(href.split("?")[1]).get("case") !== caseId,
    ),
  ).toEqual([]);
}
