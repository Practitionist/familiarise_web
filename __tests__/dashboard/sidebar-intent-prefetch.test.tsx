/**
 * The dashboard sidebar and the mobile tabs prefetch a route on intent only:
 * hover, focus or touch fires one `router.prefetch` per href, and a link never
 * prefetches by being visible.
 */
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { Inbox, MessageSquare, Calendar } from "lucide-react";

const mockPrefetch = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ prefetch: mockPrefetch }),
}));
jest.mock("next/link", () => jest.requireActual("../fixtures/still-next-link"));
jest.mock("@/components/dashboard/DashboardShellParts", () => ({
  HELP_CENTER_HREF: "/help",
  HeaderCta: () => null,
}));
jest.mock("@/components/dashboard/FindDialog", () => ({
  FindButton: () => null,
}));

import {
  CollapsibleSidebar,
  type CollapsibleSidebarGroup,
} from "@/components/dashboard/CollapsibleSidebar";
import { MobileNav } from "@/components/dashboard/MobileNav";

const GROUPS: CollapsibleSidebarGroup[] = [
  {
    items: [
      { name: "Appointments", icon: Calendar, path: "appointments" },
      { name: "Messages", icon: MessageSquare, path: "messages" },
      { name: "Library", icon: Inbox, path: "library" },
    ],
  },
];

// The prefetched set lives for the page view, so each case uses its own base.
let caseId = 0;
let base = "";

function Sidebar({ collapsed = false }: Readonly<{ collapsed?: boolean }>) {
  return (
    <CollapsibleSidebar
      groups={GROUPS}
      basePath={base}
      pathname={`${base}/appointments`}
      collapsed={collapsed}
    />
  );
}

function Mobile() {
  return (
    <MobileNav
      basePath={base}
      groups={GROUPS}
      support={{
        label: "Support requests",
        requestsHref: `${base}/support`,
        feedbackHref: `${base}/feedback`,
      }}
      orgSettings={{ label: "Org settings", href: `${base}/org-settings` }}
      tabs={["appointments", "messages", "library"]}
      pathname={`${base}/appointments`}
      switcher={null}
      onSignOut={() => {}}
    />
  );
}

const SURFACES = [
  ["sidebar", Sidebar],
  ["collapsed sidebar", () => <Sidebar collapsed />],
  ["mobile tabs", Mobile],
] as const;

const link = (name: string) => screen.getByRole("link", { name });

beforeEach(() => {
  caseId += 1;
  base = `/dashboard/consultee/c${caseId}`;
  mockPrefetch.mockClear();
});

describe.each(SURFACES)("%s", (_surface, Surface) => {
  it("renders every link with auto prefetch off and prefetches nothing on load", () => {
    render(<Surface />);
    for (const name of ["Appointments", "Messages", "Library"]) {
      expect(link(name)).toHaveAttribute("data-prefetch", "false");
    }
    expect(mockPrefetch).not.toHaveBeenCalled();
  });

  it.each([
    ["pointer hover", fireEvent.pointerEnter],
    ["focus", fireEvent.focus],
    ["touch start", fireEvent.touchStart],
  ])("prefetches only that link's route on %s", (_event, fire) => {
    render(<Surface />);
    fire(link("Messages"));
    expect(mockPrefetch).toHaveBeenCalledTimes(1);
    expect(mockPrefetch).toHaveBeenCalledWith(`${base}/messages`);
  });

  it("prefetches an href once per page view across hover, focus and touch", () => {
    render(<Surface />);
    fireEvent.pointerEnter(link("Messages"));
    fireEvent.pointerEnter(link("Messages"));
    fireEvent.focus(link("Messages"));
    fireEvent.touchStart(link("Messages"));
    expect(mockPrefetch).toHaveBeenCalledTimes(1);

    fireEvent.pointerEnter(link("Library"));
    expect(mockPrefetch).toHaveBeenCalledTimes(2);
    expect(mockPrefetch).toHaveBeenLastCalledWith(`${base}/library`);
  });

  it("navigates on a click with no prior prefetch", () => {
    render(<Surface />);
    const click = fireEvent.click(link("Messages"));
    // The stand-in link prevents default where the real Link would navigate.
    expect(click).toBe(false);
    expect(mockPrefetch).not.toHaveBeenCalled();
  });
});

describe("mobile menu sheet", () => {
  it("prefetches the support, feedback and org settings rows on intent", () => {
    render(<Mobile />);
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    for (const [name, path] of [
      ["Support requests", "support"],
      ["Send feedback", "feedback"],
      ["Org settings", "org-settings"],
    ]) {
      expect(link(name)).toHaveAttribute("data-prefetch", "false");
      fireEvent.pointerEnter(link(name));
      expect(mockPrefetch).toHaveBeenLastCalledWith(`${base}/${path}`);
    }
    expect(mockPrefetch).toHaveBeenCalledTimes(3);
  });
});
