/**
 * A click on a sidebar or mobile-tab item makes it the active item at once;
 * the spinner appears only if the navigation is still pending after 100 ms.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Inbox, MessageSquare, Calendar } from "lucide-react";

let mockPendingHref: string | null = vi.hoisted(() => null);

vi.mock("next/navigation", () => ({
  useRouter: () => ({ prefetch: vi.fn() }),
}));

vi.mock("next/link", async () => {
  const ReactActual = (await vi.importActual<typeof import("react")>("react"));
  const PendingContext = ReactActual.createContext(false);
  const Link = ({
    href,
    children,
    prefetch: _prefetch,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    href: string;
    prefetch?: boolean;
  }) => (
    <PendingContext.Provider value={mockPendingHref === href}>
      {/* The real Link navigates on a plain click; the test keeps the page still. */}
      <a
        href={href}
        {...rest}
        onClick={(event) => {
          rest.onClick?.(event);
          event.preventDefault();
        }}
      >
        {children}
      </a>
    </PendingContext.Provider>
  );
  return {
    __esModule: true,
    default: Link,
    useLinkStatus: () => ({ pending: ReactActual.useContext(PendingContext) }),
  };
});

vi.mock("@/components/dashboard/DashboardShellParts", () => ({
  HELP_CENTER_HREF: "/help",
  HeaderCta: () => null,
}));
vi.mock("@/components/dashboard/FindDialog", () => ({
  FindButton: () => null,
}));

import {
  CollapsibleSidebar,
  type CollapsibleSidebarGroup,
} from "@/components/dashboard/CollapsibleSidebar";
import { MobileNav } from "@/components/dashboard/MobileNav";

const BASE = "/dashboard/consultee/c1";
const GROUPS: CollapsibleSidebarGroup[] = [
  {
    items: [
      { name: "Appointments", icon: Calendar, path: "appointments" },
      { name: "Messages", icon: MessageSquare, path: "messages" },
      { name: "Library", icon: Inbox, path: "library" },
    ],
  },
];

function Sidebar({ pathname }: Readonly<{ pathname: string }>) {
  return (
    <CollapsibleSidebar
      groups={GROUPS}
      basePath={BASE}
      pathname={pathname}
      collapsed={false}
    />
  );
}

function Mobile({ pathname }: Readonly<{ pathname: string }>) {
  return (
    <MobileNav
      basePath={BASE}
      groups={GROUPS}
      support={null}
      tabs={["appointments", "messages", "library"]}
      pathname={pathname}
      switcher={null}
      onSignOut={() => {}}
    />
  );
}

const SURFACES = [
  ["sidebar", Sidebar],
  ["mobile tabs", Mobile],
] as const;

const link = (name: string) => screen.getByRole("link", { name });
const styledActive = (name: string) =>
  /bg-zinc-900|text-zinc-900/.test(link(name).className) &&
  !link(name).className.includes("hover:text-zinc-900 dark:text-zinc-400") &&
  link(name).hasAttribute("aria-current");
const spinner = (name: string) => link(name).querySelector("svg.animate-spin");

beforeEach(() => {
  mockPendingHref = null;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(SURFACES)("%s", (_surface, Surface) => {
  const at = `${BASE}/appointments`;

  it("moves aria-current and the active styling on a plain click", () => {
    render(<Surface pathname={at} />);
    expect(link("Appointments")).toHaveAttribute("aria-current", "page");

    fireEvent.click(link("Messages"));

    expect(link("Messages")).toHaveAttribute("aria-current", "page");
    expect(link("Appointments")).not.toHaveAttribute("aria-current");
    expect(styledActive("Messages")).toBe(true);
    expect(styledActive("Appointments")).toBe(false);
  });

  it("clears when the pathname changes", () => {
    const { rerender } = render(<Surface pathname={at} />);
    fireEvent.click(link("Messages"));
    rerender(<Surface pathname={`${BASE}/library`} />);
    expect(link("Library")).toHaveAttribute("aria-current", "page");
    expect(link("Messages")).not.toHaveAttribute("aria-current");
    // Back to the first page must not resurrect the old click.
    rerender(<Surface pathname={at} />);
    expect(link("Appointments")).toHaveAttribute("aria-current", "page");
    expect(link("Messages")).not.toHaveAttribute("aria-current");
  });

  it("clears on back and forward", () => {
    render(<Surface pathname={at} />);
    fireEvent.click(link("Messages"));
    act(() => {
      globalThis.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(link("Appointments")).toHaveAttribute("aria-current", "page");
    expect(link("Messages")).not.toHaveAttribute("aria-current");
  });

  it.each([
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["middle", { button: 1 }],
  ])("ignores a %s click", (_name, init) => {
    render(<Surface pathname={at} />);
    fireEvent.click(link("Messages"), init);
    expect(link("Appointments")).toHaveAttribute("aria-current", "page");
    expect(link("Messages")).not.toHaveAttribute("aria-current");
  });

  it("keeps the active item on a click of the active item", () => {
    render(<Surface pathname={at} />);
    fireEvent.click(link("Appointments"));
    expect(link("Appointments")).toHaveAttribute("aria-current", "page");
  });

  it("shows the spinner only after 100 ms of pending", () => {
    mockPendingHref = `${BASE}/messages`;
    render(<Surface pathname={at} />);
    fireEvent.click(link("Messages"));

    expect(spinner("Messages")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(99);
    });
    expect(spinner("Messages")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(spinner("Messages")).not.toBeNull();
    expect(spinner("Library")).toBeNull();
  });

  it("never shows the spinner when the navigation ends inside 100 ms", () => {
    mockPendingHref = `${BASE}/messages`;
    const { rerender } = render(<Surface pathname={at} />);
    act(() => {
      vi.advanceTimersByTime(60);
    });
    mockPendingHref = null;
    rerender(<Surface pathname={at} />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(spinner("Messages")).toBeNull();
  });

  it("drops the optimistic item when the navigation ends without a path change", () => {
    mockPendingHref = `${BASE}/messages`;
    const { rerender } = render(<Surface pathname={at} />);
    fireEvent.click(link("Messages"));
    expect(link("Messages")).toHaveAttribute("aria-current", "page");
    // The Link reports pending, then settles; the server redirected back.
    rerender(<Surface pathname={at} />);
    mockPendingHref = null;
    rerender(<Surface pathname={at} />);
    expect(link("Appointments")).toHaveAttribute("aria-current", "page");
    expect(link("Messages")).not.toHaveAttribute("aria-current");
  });
});
