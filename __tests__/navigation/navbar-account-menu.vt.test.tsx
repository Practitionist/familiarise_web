/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockSignOut = vi.hoisted(() => vi.fn());
const mockUseSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth-client", () => ({ useSession: () => mockUseSession() }));
vi.mock("@/lib/auth/sign-out", () => ({
  signOutEverywhere: (to: string) => mockSignOut(to),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/explore/experts" }));
vi.mock("@/hooks/useRememberedAuth", () => ({
  useRememberedAuth: () => null,
  resolveAuthView: ({
    user,
  }: {
    user: { name?: string; image?: string } | null;
  }) =>
    user
      ? { mode: "authed", name: user.name ?? null, image: user.image ?? null }
      : { mode: "anonymous", name: null, image: null },
}));
vi.mock("@/providers/AnnouncementBarProvider", () => ({
  useAnnouncementBar: () => ({ isVisible: false }),
}));

import Navbar from "@/components/Navbar";

// jsdom has no media queries; the drawer watches one to close itself on desktop.
window.matchMedia = vi.fn().mockReturnValue({
  matches: false,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
});

const mockFetch = vi.fn();
const tree = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <Navbar />
  </QueryClientProvider>
);
const renderNavbar = (client = new QueryClient()) => render(tree(client));
const FACETS = {
  facets: [
    {
      kind: "expert",
      key: "expert",
      label: "Expert",
      href: "/dashboard/consultant/c1/home",
    },
    {
      kind: "organization",
      key: "org:o1",
      label: "Acme",
      href: "/dashboard/organization/o1",
    },
  ],
};

// Radix opens its trigger on Enter, the keyboard path the menu must support.
const openMenu = () =>
  fireEvent.keyDown(screen.getByRole("button", { name: "Account menu" }), {
    key: "Enter",
  });

const USER = {
  id: "u1",
  name: "Asha Rao",
  role: "CONSULTANT",
  expertProfileId: "c1",
  learnerProfileId: "l1",
};

const href = (name: string) =>
  screen.getByRole("menuitem", { name }).getAttribute("href");

describe("Navbar account menu", () => {
  beforeEach(() => {
    mockSignOut.mockReset();
    mockFetch.mockReset();
    globalThis.fetch = mockFetch as unknown as typeof fetch;
    mockUseSession.mockReturnValue({ data: { user: USER }, isPending: false });
  });

  it("shows the personal doors and a skeleton while the facets load, then My library, Settings, Help Center and Sign out", () => {
    mockFetch.mockReturnValue(new Promise(() => undefined));
    renderNavbar();
    openMenu();
    expect(href("Expert dashboard")).toBe("/dashboard/go/expert");
    expect(href("Learner dashboard")).toBe("/dashboard/go/client");
    expect(
      screen.getByRole("status", { name: "Loading dashboards" }),
    ).toBeTruthy();
    expect(href("My library")).toBe("/dashboard/go/library");
    expect(href("Settings")).toBe("/dashboard/consultant/c1/settings/account");
    expect(href("Help Center")).toBe("/support");
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    expect(mockSignOut).toHaveBeenCalledWith("/auth/signin");
  });

  it("renders the fetched facets, including organizations, once the menu has opened", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => FACETS });
    renderNavbar();
    expect(mockFetch).not.toHaveBeenCalled();
    openMenu();
    await waitFor(() =>
      expect(href("Acme")).toBe("/dashboard/organization/o1"),
    );
    expect(href("Expert dashboard")).toBe("/dashboard/consultant/c1/home");
    expect(
      screen.queryByRole("status", { name: "Loading dashboards" }),
    ).toBeNull();
    expect(mockFetch).toHaveBeenCalledWith("/api/user/dashboard-facets");
    expect(href("My library")).toBe("/dashboard/go/library");
  });

  it("falls back to All dashboards when the facets cannot be loaded", async () => {
    mockFetch.mockResolvedValue({ ok: false, json: async () => ({}) });
    renderNavbar();
    openMenu();
    await waitFor(() => expect(href("All dashboards")).toBe("/dashboard"));
    expect(href("My library")).toBe("/dashboard/go/library");
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
  });

  it("refetches on reopen when the session gains a membership", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => FACETS });
    const client = new QueryClient();
    const view = renderNavbar(client);
    openMenu();
    await waitFor(() => expect(href("Acme")).toBeTruthy());
    expect(mockFetch).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    mockUseSession.mockReturnValue({
      data: {
        user: {
          ...USER,
          organizationMemberships: [{ organizationId: "o2", role: "ADMIN" }],
        },
      },
      isPending: false,
    });
    view.rerender(tree(client));
    openMenu();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
  });

  it("refetches on reopen once the cached facets are older than 30 seconds", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => FACETS });
    const now = vi.spyOn(Date, "now");
    const start = Date.now();
    now.mockReturnValue(start);
    renderNavbar();
    openMenu();
    await waitFor(() => expect(href("Acme")).toBeTruthy());
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    now.mockReturnValue(start + 31_000);
    openMenu();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    now.mockRestore();
  });
});

describe("Navbar currency", () => {
  it("offers no currency control on desktop or in the mobile menu", () => {
    mockUseSession.mockReturnValue({ data: null, isPending: false });
    renderNavbar();
    expect(screen.queryByRole("button", { name: /INR/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Toggle Navigation" }));
    expect(screen.getAllByRole("button", { name: "Close menu" })).toBeTruthy();
    expect(screen.queryByText("Currency")).toBeNull();
    expect(screen.queryByRole("button", { name: /INR/ })).toBeNull();
  });
});

describe("Navbar signed out", () => {
  beforeEach(() => {
    mockUseSession.mockReturnValue({ data: null, isPending: false });
  });

  it("offers Sign in and Join free in the bar and in the drawer, and Escape closes it", () => {
    renderNavbar();
    const join = () =>
      screen.getByRole("link", { name: "Join free" }).getAttribute("href");
    expect(join()).toBe("/auth/signup");

    fireEvent.click(screen.getByRole("button", { name: "Toggle Navigation" }));
    const drawer = screen.getByRole("dialog", { name: "Menu" });
    // The open drawer hides the bar from the accessibility tree.
    expect(join()).toBe("/auth/signup");
    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Pricing" })).toBeTruthy();

    fireEvent.keyDown(drawer, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Navbar desktop menus", () => {
  beforeEach(() => {
    mockUseSession.mockReturnValue({ data: null, isPending: false });
  });

  const explore = () => screen.getByRole("button", { name: "Explore" });
  const expanded = () => explore().getAttribute("aria-expanded");
  // jsdom has no PointerEvent, so `pointerType` is set on a plain event.
  const enter = (pointerType: string) => {
    const event = new MouseEvent("pointerover", { bubbles: true });
    Object.defineProperty(event, "pointerType", { value: pointerType });
    fireEvent(explore(), event);
  };

  it("stays open when a mouse hovers and then clicks", () => {
    renderNavbar();
    enter("mouse");
    expect(expanded()).toBe("true");
    fireEvent.click(explore());
    expect(expanded()).toBe("true");
  });

  it("toggles on a touch tap or a key press", () => {
    renderNavbar();
    enter("touch");
    expect(expanded()).toBe("false");
    fireEvent.click(explore());
    expect(expanded()).toBe("true");
    fireEvent.click(explore());
    expect(expanded()).toBe("false");
  });

  it("draws the solid bar when the page loads already scrolled", () => {
    Object.defineProperty(window, "scrollY", {
      value: 400,
      configurable: true,
    });
    renderNavbar();
    expect(screen.getByRole("navigation").className).toContain(
      "bg-background/90",
    );
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  });
});
