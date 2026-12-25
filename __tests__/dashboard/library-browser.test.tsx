// Invariant: the Library draws what the server arranged: type headings with
// their counts, schedule weeks, the newest document awaiting the viewer
// unfolded with a way into its thread, and an old `?view=flat` link still opens.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
const nav = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/expert/e1/recordings",
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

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
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  nav.search = "";
});

async function show(artifact: "documents" | "recordings", page: unknown) {
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => page,
  })) as unknown as typeof fetch;
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <PersonalLibrary tree="expert" profileId="e1" artifact={artifact} />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const session = {
  appointmentId: "a1",
  kind: "MENTORSHIP",
  title: "PM mentorship",
  startsAt: "2026-12-01T04:30:00Z",
  sessionCount: 2,
  expertName: "Riya Menon",
  counterpartName: "Neha Kapoor",
};

const row = (n: number, day: string) => ({
  id: `a1:slot-${n}`,
  title: `Session ${n}`,
  slotOrdinal: n,
  slotNumber: n,
  sessionAt: `${day}T04:30:00Z`,
  state: "not_recorded",
  durationInMinutes: 0,
  catchUp: null,
  shared: null,
  removed: null,
  declinedBy: null,
  keptUntil: null,
  parts: [],
  removedParts: [],
});

const headings = () =>
  [...container.querySelectorAll("h2, h3, h4")].map((h) => h.textContent);

it("says a mentorship is running and counts weeks from the first session", async () => {
  nav.search = "view=flat";
  await show("recordings", {
    groups: [
      {
        session,
        files: [row(1, "2026-12-01"), row(2, "2026-12-15")],
        timeline: {
          viewerRole: "host",
          sessionCount: 2,
          firstSessionAt: "2026-12-01T04:30:00Z",
          lastSessionAt: "2026-12-15T04:30:00Z",
          phase: "running",
          retention: null,
          moreUpcoming: 0,
        },
      },
    ],
    total: 12,
    page: 1,
    pageSize: 10,
  });
  expect(headings()).toEqual([
    "PM mentorship",
    "Week 315–21 Dec",
    "Week 11–7 Dec",
  ]);
  expect(container.textContent).toContain("Running");
});

const version = {
  id: "v1",
  versionNo: 1,
  originalName: "portfolio.pdf",
  uploadedByRole: "LEARNER",
  uploadedBy: "Neha",
  isExpertReply: false,
  reviewStatus: "PENDING",
  reviewNotesExcerpt: null,
  uploadedAt: "2026-12-11T04:30:00Z",
  url: "/v1",
};

const thread = (id: string, day: string, needsYou: boolean) => ({
  id,
  title: `${id}.pdf`,
  source: "learner",
  startedBy: "Neha",
  status: "WAITING_FOR_EXPERT",
  needsYou,
  chip: { label: "Your turn", tone: "caution" },
  action: needsYou ? "review" : null,
  noteBy: "Your note",
  removalRequested: false,
  latest: {
    id: "v1",
    versionNo: 1,
    originalName: `${id}.pdf`,
    uploadedAt: `${day}T04:30:00Z`,
    url: "/v1",
  },
  versionCount: 1,
  versions: [version],
});

it("unfolds the newest document awaiting the viewer and links its thread", async () => {
  await show("documents", {
    groups: [
      {
        session,
        files: [
          thread("older", "2026-12-02", true),
          thread("newer", "2026-12-09", true),
        ],
      },
    ],
    total: 1,
    page: 1,
    pageSize: 10,
  });
  const unfolded = [...container.querySelectorAll("ol")].map(
    (list) =>
      `${list.getAttribute("aria-label")} ${list.hidden ? "folded" : "open"}`,
  );
  expect(unfolded).toEqual([
    "Versions of older.pdf, newest first folded",
    "Versions of newer.pdf, newest first open",
  ]);
  expect(
    container
      .querySelector('a[aria-label="Review: newer.pdf"]')
      ?.getAttribute("href"),
  ).toBe("/dashboard/expert/e1/appointments/a1/documents?thread=newer");
});
