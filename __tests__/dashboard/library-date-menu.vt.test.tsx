// Invariant: the Library date menu writes `from` and `to` as local YYYY-MM-DD
// days in one URL update.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// The session-backed zone hook loads the auth client, which jsdom cannot import.
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/consultee/c1/library",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

const replaceUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (url: string) => replaceUrl(url),
}));

import { formatInViewerZone } from "@/lib/time/viewer-zone";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { PersonalLibrary } from "@/components/dashboard/library/PersonalLibrary";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  globalThis.fetch = vi.fn(
    () => new Promise(() => {}),
  ) as unknown as typeof fetch;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  replaceUrl.mockClear();
});

it("writes both days of a preset in one update", () => {
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <PersonalLibrary
          tree="consultee"
          profileId="c1"
          artifact="recordings"
        />
      </QueryClientProvider>,
    ),
  );
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label^="Date:"]',
  );
  expect(trigger).not.toBeNull();
  act(() => {
    trigger?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    trigger?.click();
  });
  const today = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "Today",
  );
  expect(today).toBeDefined();
  act(() => today?.click());

  // "Today" is the viewer zone's calendar day, not the runner's.
  const day = formatInViewerZone(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  expect(replaceUrl).toHaveBeenCalledTimes(1);
  const params = new URLSearchParams(
    String(replaceUrl.mock.calls[0][0]).split("?")[1],
  );
  expect(params.get("from")).toBe(day);
  expect(params.get("to")).toBe(day);
});
