/**
 * A click on a Library tab answers at once: the clicked tab takes the
 * highlight and the panel becomes the loading skeleton, while `aria-current`
 * stays on the page the server last rendered. A new-tab click changes nothing.
 */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

jest.mock("next/navigation", () => ({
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

import { LibraryTabNav } from "@/components/dashboard/library/LibraryTabNav";

const BASE = "/dashboard/consultee/c1/library";
const TABS = ["purchases", "recordings", "documents"] as const;

function Nav({ active }: Readonly<{ active: (typeof TABS)[number] }>) {
  return (
    <LibraryTabNav
      title="Library"
      basePath={BASE}
      tabs={TABS}
      active={active}
      carryScope={false}
    >
      <p>panel for {active}</p>
    </LibraryTabNav>
  );
}

const tab = (name: string) => screen.getByRole("link", { name });
const highlighted = (name: string) =>
  tab(name).className.includes("border-foreground");

it("moves the highlight and shows the skeleton on a plain click, keeping aria-current", () => {
  render(<Nav active="recordings" />);
  expect(screen.getByText("panel for recordings")).toBeInTheDocument();
  expect(highlighted("Session recordings")).toBe(true);

  fireEvent.click(tab("Session documents"));

  expect(highlighted("Session documents")).toBe(true);
  expect(highlighted("Session recordings")).toBe(false);
  expect(tab("Session recordings")).toHaveAttribute("aria-current", "page");
  expect(tab("Session documents")).not.toHaveAttribute("aria-current");
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  expect(screen.queryByText("panel for recordings")).toBeNull();
});

it("clears the pending state when the server answers with the new tab", () => {
  const { rerender } = render(<Nav active="recordings" />);
  fireEvent.click(tab("Session documents"));
  rerender(<Nav active="documents" />);
  expect(screen.getByText("panel for documents")).toBeInTheDocument();
  expect(screen.queryByText("Loading…")).toBeNull();
  expect(tab("Session documents")).toHaveAttribute("aria-current", "page");
});

it("clears the pending state on back and forward", () => {
  render(<Nav active="recordings" />);
  fireEvent.click(tab("Purchases"));
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  act(() => {
    globalThis.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(screen.getByText("panel for recordings")).toBeInTheDocument();
  expect(highlighted("Session recordings")).toBe(true);
});

it.each([
  ["ctrl", { ctrlKey: true }],
  ["meta", { metaKey: true }],
  ["shift", { shiftKey: true }],
  ["middle", { button: 1 }],
])("leaves the page alone on a %s click", (_name, init) => {
  render(<Nav active="recordings" />);
  fireEvent.click(tab("Session documents"), init);
  expect(screen.getByText("panel for recordings")).toBeInTheDocument();
  expect(highlighted("Session recordings")).toBe(true);
  expect(highlighted("Session documents")).toBe(false);
});

it("does not show the skeleton when the active tab is clicked again", () => {
  render(<Nav active="recordings" />);
  fireEvent.click(tab("Session recordings"));
  expect(screen.getByText("panel for recordings")).toBeInTheDocument();
});
