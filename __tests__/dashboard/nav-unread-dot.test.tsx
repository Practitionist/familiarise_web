/**
 * The unread dot on Messages: a dot with an accessible name in the sidebar, the
 * collapsed rail and the phone tabs, put out by opening Messages.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderHook, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MessageSquare } from "lucide-react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/dashboard/learner/1/home",
  useSearchParams: () => new URLSearchParams(),
}));

import { SidebarNavGroups } from "@/components/dashboard/CollapsibleSidebar";
import { MobileNav } from "@/components/dashboard/MobileNav";
import { useMarkMessagesSeen } from "@/hooks/useChatUnreadDot";
import { usePersonalNavBadges } from "@/hooks/usePersonalNavBadges";

const base = "/dashboard/learner/1";
const groups = [
  {
    items: [
      {
        name: "Messages",
        icon: MessageSquare,
        path: "messages",
        badgeKey: "messages",
        badge: "dot" as const,
      },
    ],
  },
];

let unread = true;
const fetchMock = vi.fn(async (_url: string, init?: { method?: string }) => {
  if (init?.method === "POST") unread = false;
  return { ok: true, json: async () => ({ unread }) };
});

beforeEach(() => {
  unread = true;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])(
  "names the sidebar link as unread (collapsed: %s)",
  (collapsed) => {
    render(
      <SidebarNavGroups
        groups={groups}
        basePath={base}
        pathname={`${base}/home`}
        collapsed={collapsed}
      />,
    );
    expect(
      screen.getByRole("link", { name: "Messages unread" }),
    ).toBeInTheDocument();
  },
);

it("names the phone tab as unread", () => {
  render(
    <MobileNav
      basePath={base}
      groups={groups}
      support={null}
      tabs={["messages"]}
      pathname={`${base}/home`}
      switcher={null}
      onSignOut={vi.fn()}
    />,
  );
  expect(screen.getByRole("link", { name: /unread/ })).toHaveTextContent(
    "Messages",
  );
});

it("shows the dot from our database and puts it out once when Messages opens", async () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const nav = renderHook(() => usePersonalNavBadges({}), { wrapper });
  await waitFor(() => expect(nav.result.current.messages).toBe("dot"));

  renderHook(() => useMarkMessagesSeen(), { wrapper });
  await waitFor(() => expect(nav.result.current.messages).toBeUndefined());

  const posts = fetchMock.mock.calls.filter(([, i]) => i?.method === "POST");
  expect(posts).toHaveLength(1);
});
