/**
 * The "Key" button: the status legend behind a popover that opens on a click,
 * on Enter and on keyboard focus, and closes on Escape and an outside click.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

import { SlotKeyButton } from "@/components/scheduling/SlotKeyButton";

const original = globalThis.ResizeObserver;
beforeAll(() => {
  // Radix measures the trigger to place the popover; jsdom has no observer.
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});
afterAll(() => {
  globalThis.ResizeObserver = original;
});

function renderKey() {
  render(
    <>
      <SlotKeyButton>
        <p>Open: free to book</p>
      </SlotKeyButton>
      <button type="button">Elsewhere</button>
    </>,
  );
  return screen.getByRole("button", { name: "Key" });
}

const legend = () => screen.queryByText("Open: free to book");
/** Moves keyboard focus onto `element`, as Tab does: focus, then the key's release there. */
function tabTo(element: HTMLElement): void {
  act(() => element.focus());
  fireEvent.keyUp(element, { key: "Tab" });
}
/** Radix arms its outside-press listener a tick after the popover mounts. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

describe("SlotKeyButton", () => {
  it("is a closed, named button until asked", () => {
    const key = renderKey();
    expect(key).toHaveAttribute("aria-expanded", "false");
    expect(legend()).toBeNull();
  });

  it("opens on a click and closes on Escape, without opening again", async () => {
    const key = renderKey();
    fireEvent.pointerDown(key);
    act(() => key.focus());
    expect(legend()).toBeNull();
    fireEvent.click(key);

    expect(key).toHaveAttribute("aria-expanded", "true");
    expect(legend()).toBeInTheDocument();
    expect(
      screen.getByRole("dialog", { name: "What the colours mean" }),
    ).toContainElement(legend());

    await settle();
    fireEvent.keyDown(document.activeElement ?? key, { key: "Escape" });
    await settle();
    // Focus is back on the button, where the Escape key is released.
    fireEvent.keyUp(key, { key: "Escape" });
    expect(legend()).toBeNull();
    expect(key).toHaveAttribute("aria-expanded", "false");
  });

  it("stays closed when focus arrives without the Tab key", () => {
    const key = renderKey();
    act(() => key.focus());
    expect(legend()).toBeNull();
  });

  it("opens on keyboard focus and leaves the focus on the button", () => {
    const key = renderKey();
    tabTo(key);
    expect(legend()).toBeInTheDocument();
    expect(document.activeElement).toBe(key);
  });

  it("keeps the key open on Enter after focus, and moves into it to be read", () => {
    const key = renderKey();
    tabTo(key);
    // Enter and Space reach a button as a click.
    fireEvent.click(key);
    expect(legend()).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("dialog"));

    fireEvent.click(key);
    expect(legend()).toBeNull();
  });

  it("closes on a press outside", async () => {
    const key = renderKey();
    fireEvent.pointerDown(key);
    fireEvent.click(key);
    await settle();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
    await settle();
    expect(legend()).toBeNull();
  });

  it("closes when keyboard focus moves on, and opens again when it comes back", async () => {
    const key = renderKey();
    tabTo(key);
    await settle();
    tabTo(screen.getByRole("button", { name: "Elsewhere" }));
    await settle();
    expect(legend()).toBeNull();

    tabTo(key);
    expect(legend()).toBeInTheDocument();
  });

  it("opens on keyboard focus again after a press outside closed it", async () => {
    const key = renderKey();
    fireEvent.pointerDown(key);
    fireEvent.click(key);
    await settle();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
    await settle();
    expect(legend()).toBeNull();

    tabTo(key);
    expect(legend()).toBeInTheDocument();
  });
});
