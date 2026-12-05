/**
 * The shared pending-nav helper and the three navs that adopt it: a plain
 * click shows the clicked item and a skeleton at once, `aria-current` stays on
 * the route the server rendered, and a new active key, back/forward, a
 * modified click or a click on the active item leaves nothing pending.
 */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

let mockPathname = "/s/settings/account";
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("next/link", () => {
  const Link = ({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    // The real Link navigates on a plain click; the test keeps the page still.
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
  );
  return {
    __esModule: true,
    default: Link,
    useLinkStatus: () => ({ pending: false }),
  };
});

import { PendingSwap, usePendingNav } from "@/components/dashboard/PendingNav";
import { SettingsLayout } from "@/components/dashboard/SettingsLayout";
import { HelpSupportLayout } from "@/components/dashboard/shared/support/HelpSupportLayout";
import { SellPageShell } from "@/components/offerings/list/SellPageShell";

const KEYS = ["a", "b"] as const;

function Probe({ active }: Readonly<{ active: string }>) {
  const { shownKey, isPending, onNavClick } = usePendingNav(active);
  return (
    <nav>
      {KEYS.map((key) => (
        <a
          key={key}
          href={`/${key}`}
          aria-current={key === active ? "page" : undefined}
          data-shown={key === shownKey}
          onClick={(event) => {
            onNavClick(key)(event);
            event.preventDefault();
          }}
        >
          {key}
        </a>
      ))}
      <PendingSwap isPending={isPending} fallback={<p>skeleton</p>}>
        <p>panel {active}</p>
      </PendingSwap>
    </nav>
  );
}

const shown = (name: string) =>
  screen.getByRole("link", { name }).getAttribute("data-shown") === "true";

describe("usePendingNav", () => {
  it("sets pending on a plain click and keeps aria-current on the active key", () => {
    render(<Probe active="a" />);
    fireEvent.click(screen.getByRole("link", { name: "b" }));
    expect(shown("b")).toBe(true);
    expect(shown("a")).toBe(false);
    expect(screen.getByRole("link", { name: "a" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByText("skeleton")).toBeInTheDocument();
    expect(screen.queryByText("panel a")).toBeNull();
  });

  it("clears pending when the active key changes", () => {
    const { rerender } = render(<Probe active="a" />);
    fireEvent.click(screen.getByRole("link", { name: "b" }));
    rerender(<Probe active="b" />);
    expect(screen.getByText("panel b")).toBeInTheDocument();
    expect(screen.queryByText("skeleton")).toBeNull();
  });

  it("clears pending on popstate", () => {
    render(<Probe active="a" />);
    fireEvent.click(screen.getByRole("link", { name: "b" }));
    act(() => {
      globalThis.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByText("panel a")).toBeInTheDocument();
    expect(shown("a")).toBe(true);
  });

  it.each([
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["middle", { button: 1 }],
  ])("ignores a %s click", (_name, init) => {
    render(<Probe active="a" />);
    fireEvent.click(screen.getByRole("link", { name: "b" }), init);
    expect(screen.getByText("panel a")).toBeInTheDocument();
    expect(shown("a")).toBe(true);
  });

  it("ignores a click on the active item", () => {
    render(<Probe active="a" />);
    fireEvent.click(screen.getByRole("link", { name: "a" }));
    expect(screen.getByText("panel a")).toBeInTheDocument();
  });
});

describe("adopting navs swap in the skeleton on a plain click", () => {
  it("SettingsLayout: section click shows that section's header and a form skeleton", () => {
    mockPathname = "/s/settings";
    const groups = [
      {
        title: "Account",
        sections: [
          {
            key: "account",
            label: "Account details",
            href: "/s/settings/account",
          },
          { key: "privacy", label: "Privacy", href: "/s/settings/privacy" },
        ],
      },
    ];
    render(
      <SettingsLayout title="Settings" groups={groups} basePath="/s/settings">
        <p>hub children</p>
      </SettingsLayout>,
    );
    expect(screen.getByText("hub children")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: /Privacy/ }));
    expect(
      screen.getByRole("heading", { name: "Privacy" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("hub children")).toBeNull();
  });

  it("HelpSupportLayout: tab click highlights it and swaps the page for the skeleton", () => {
    mockPathname = "/d/support";
    render(
      <HelpSupportLayout basePath="/d">
        <p>support children</p>
      </HelpSupportLayout>,
    );
    const tab = screen.getByRole("link", { name: /Reports & appeals/ });
    fireEvent.click(tab);
    expect(tab.className).toContain("border-foreground");
    expect(screen.getByRole("link", { name: /Support cases/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("support children")).toBeNull();
  });

  it("SellPageShell: tab click highlights it and swaps the list for the skeleton", () => {
    render(
      <SellPageShell
        consultantId="c1"
        title="Programs"
        description="d"
        tabs={{
          page: "programs",
          active: "webinars",
          options: [
            { value: "webinars", label: "Webinars" },
            { value: "classes", label: "Classes" },
          ],
        }}
      >
        <p>sell list</p>
      </SellPageShell>,
    );
    const tab = screen.getByRole("link", { name: "Classes" });
    fireEvent.click(tab);
    expect(tab.className).toContain("bg-card");
    expect(screen.getByRole("link", { name: "Webinars" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("sell list")).toBeNull();
  });
});
