/**
 * The leave guard on the allocate page, around "Next request": it holds the
 * link while picks are unsaved, and lets it through once they are saved.
 */
import { beforeAll, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
}));
vi.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => {},
}));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
// The grid, reduced to what it tells its host: unsaved picks, then a save.
vi.mock("@/components/scheduling/SafeUnifiedCalendar", () => ({
  SafeUnifiedCalendar: (props: {
    onUnsavedPicksChange?: (unsaved: boolean, kept: boolean) => void;
    onAllocationComplete?: (result: { success: boolean }) => void;
  }) => (
    <>
      <button
        type="button"
        onClick={() => props.onUnsavedPicksChange?.(true, true)}
      >
        Pick a time
      </button>
      <button
        type="button"
        onClick={() => {
          props.onUnsavedPicksChange?.(false, false);
          props.onAllocationComplete?.({ success: true });
        }}
      >
        Save the picks
      </button>
    </>
  ),
}));

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import { AllocateClient } from "@/app/dashboard/expert/[expertId]/(features)/requests/[requestId]/allocate/AllocateClient";

const NEXT = "/in-app/requests/r2/allocate?type=subscription";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

/** Clicks "Next request" and reports whether the guard held the click. */
function nextRequestIsHeld(): boolean {
  const link = screen.getByRole("link", { name: "Next request" });
  let held = false;
  // Runs after the guard's capture listener; jsdom cannot navigate, so stop it here.
  link.addEventListener(
    "click",
    (event) => {
      held = event.defaultPrevented;
      event.preventDefault();
    },
    { once: true },
  );
  fireEvent.click(link);
  return held;
}

it("holds Next request while picks are unsaved and lets it through once they are saved", async () => {
  render(
    <AllocateClient
      subject={{
        expertProfileId: "c1",
        eventType: "mentorship",
        eventId: "r1",
        sessionDurationInHours: 1,
      }}
      settled
      backHref="/in-app/requests"
      title="Spanish B1"
      viewerZone="Asia/Kolkata"
      nextRequestHref={NEXT}
    />,
  );

  // Nothing picked yet: the header link is an ordinary link.
  await screen.findByRole("button", { name: "Pick a time" });
  expect(nextRequestIsHeld()).toBe(false);
  expect(screen.queryByRole("alertdialog")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Pick a time" }));
  expect(nextRequestIsHeld()).toBe(true);
  expect(screen.getByRole("alertdialog")).toHaveAccessibleName(
    "Leave without saving your picks?",
  );
  fireEvent.click(screen.getByRole("button", { name: "Stay" }));

  fireEvent.click(screen.getByRole("button", { name: "Save the picks" }));
  expect(screen.getByRole("status").textContent).toContain("Times saved");
  expect(nextRequestIsHeld()).toBe(false);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(push).not.toHaveBeenCalled();
});
