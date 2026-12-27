/**
 * The leave guard: while there are unsaved picks, closing the tab asks first
 * and a click on an in-app link is held until the expert chooses to leave.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

import { UnsavedPicksGuard } from "@/components/scheduling/UnsavedPicksGuard";

beforeEach(() => push.mockClear());

function renderGuard(active: boolean, picksKept = true) {
  return render(
    <>
      <UnsavedPicksGuard active={active} picksKept={picksKept} />
      <a href="/in-app/requests">Requests</a>
      <a href="/in-app/availability" target="_blank">
        Edit my hours
      </a>
      <a href="/files/report.pdf" download>
        Download
      </a>
      <a href="https://example.com/help">Help</a>
      <a href="#picks">Jump to picks</a>
    </>,
  );
}

/** Clicks the link and reports whether the browser would still follow it. */
function follows(name: string, init: MouseEventInit = {}): boolean {
  const link = screen.getByRole("link", { name });
  let held = false;
  // Runs after the guard's capture listener; jsdom cannot navigate, so stop it here.
  const record = (event: Event) => {
    held = event.defaultPrevented;
    event.preventDefault();
  };
  link.addEventListener("click", record, { once: true });
  fireEvent.click(link, init);
  return !held;
}

const dialog = () => screen.queryByRole("alertdialog");

function unloadIsBlocked(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("UnsavedPicksGuard", () => {
  it("does nothing while there is nothing unsaved", () => {
    renderGuard(false);
    expect(unloadIsBlocked()).toBe(false);
    expect(follows("Requests")).toBe(true);
    expect(dialog()).toBeNull();
  });

  it("asks before the tab is closed or reloaded", () => {
    renderGuard(true);
    expect(unloadIsBlocked()).toBe(true);
  });

  it("stops asking once the picks are saved or cleared", () => {
    const view = renderGuard(true);
    view.rerender(<UnsavedPicksGuard active={false} picksKept />);
    expect(unloadIsBlocked()).toBe(false);
  });

  it("holds a click on an in-app link and asks, then leaves on request", () => {
    renderGuard(true);
    expect(follows("Requests")).toBe(false);
    expect(dialog()).toHaveAccessibleName("Leave without saving your picks?");
    expect(push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(push).toHaveBeenCalledWith("/in-app/requests");
  });

  it("says the picks are kept for the tab only when they were stored", () => {
    renderGuard(true);
    follows("Requests");
    expect(dialog()?.textContent).toContain(
      "They are kept in this browser tab, and checked again when you come back.",
    );
  });

  it("warns that leaving loses the picks when the browser could not keep them", () => {
    renderGuard(true, false);
    follows("Requests");
    expect(dialog()?.textContent).toContain(
      "this browser could not keep them. If you leave, they are lost.",
    );
    expect(dialog()?.textContent).not.toContain("kept in this browser tab");
  });

  it("stays on the page when the expert chooses to", () => {
    renderGuard(true);
    follows("Requests");
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    expect(push).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it.each([
    ["a link that opens a new tab", "Edit my hours", {}],
    ["a download", "Download", {}],
    ["another site, which the browser's own prompt covers", "Help", {}],
    ["a jump within the page", "Jump to picks", {}],
    ["a Ctrl-click", "Requests", { ctrlKey: true }],
    ["a Cmd-click", "Requests", { metaKey: true }],
    ["a Shift-click", "Requests", { shiftKey: true }],
    ["a middle click", "Requests", { button: 1 }],
  ])("never intercepts %s", (_what, name, init) => {
    renderGuard(true);
    expect(follows(name, init)).toBe(true);
    expect(dialog()).toBeNull();
  });
});
