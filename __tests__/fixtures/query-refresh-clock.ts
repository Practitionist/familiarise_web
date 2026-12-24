import { vi } from "vitest";
import { act } from "react";
import { focusManager } from "@tanstack/react-query";

/** Settle the fetch and the library's setTimeout(0) notify batch. */
export async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
  });
}

/** The viewer leaves the tab and comes back. */
export async function returnToTab() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await flush();
}

/** Move the fake clock, then settle what it fired. */
export async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}
