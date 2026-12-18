/**
 * The "Key" button: the status legend behind a popover that opens on a click,
 * on Enter and on keyboard focus, and closes on Escape and an outside click.
 */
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
    expect(legend()).toBeNull();
    expect(key).toHaveAttribute("aria-expanded", "false");
  });

  it("opens on keyboard focus and leaves the focus on the button", () => {
    const key = renderKey();
    act(() => key.focus());
    expect(legend()).toBeInTheDocument();
    expect(document.activeElement).toBe(key);
  });

  it("keeps the key open on Enter after focus, and moves into it to be read", () => {
    const key = renderKey();
    act(() => key.focus());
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

  it("closes when keyboard focus moves on", async () => {
    const key = renderKey();
    act(() => key.focus());
    await settle();
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
    await settle();
    expect(legend()).toBeNull();
  });
});
