/**
 * @vitest-environment jsdom
 */

/**
 * The booking page's Resources cards settle instead of waiting on reads the
 * server can only refuse: a closed booking and an operator's view send none,
 * and a refusal is asked once, not retried.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href }, children),
}));

import {
  ResourceSnapshot,
  type ResourcesWithheld,
} from "@/components/appointments/detail/ResourceSnapshot";
import { SessionSchedule } from "@/components/appointments/detail/SessionSchedule";
import { storedSessionNumbers } from "@/lib/appointments/stored-session-numbers";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const HREFS = { documents: "/docs", recordings: "/recs" };
const fetchMock = vi.fn();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(
  withheld: ResourcesWithheld | null,
  documents = true,
  endedRefunded = false,
  beside: React.ReactNode = null,
) {
  // The app's client retries twice by default (providers/ReactQueryProvider.tsx).
  const client = new QueryClient({
    defaultOptions: { queries: { retry: 2, retryDelay: 0 } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        {beside}
        <ResourceSnapshot
          appointmentId="appt-1"
          supportsDocuments={documents}
          hrefs={HREFS}
          withheld={withheld}
          endedRefunded={endedRefunded}
        />
      </QueryClientProvider>,
    ),
  );
}

// The shape `answerFileRoute` sends for a refusal; jsdom has no `Response`.
const notFound = () => ({
  ok: false,
  status: 404,
  json: async () => ({ code: "NOT_FOUND", error: "Not found." }),
});

describe("Resources on the booking page", () => {
  it("a closed booking settles on one sentence and sends no read", async () => {
    await render("closed");
    expect(container.textContent).toBe("No resources for this booking.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an operator is told whose resources these are and sends no read", async () => {
    await render("operator");
    expect(container.textContent).toBe(
      "Only the learner and the expert can open this booking's resources.",
    );
    await render("operator", false);
    expect(container.textContent).toBe(
      "Only the attendees and the host can open this booking's resources.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a refused read is asked once and settles on its sentence", async () => {
    fetchMock.mockImplementation(async () => notFound());
    await render(null);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.sort()).toEqual([
      "/api/appointments/appt-1/documents",
      "/api/appointments/appt-1/materials",
      "/api/appointments/appt-1/recordings",
    ]);
    expect(container.textContent).toContain(
      "Recordings are available to this booking's attendees.",
    );
    expect(container.querySelector(".animate-pulse")).toBeNull();
  });

  it("a refused Recordings read names the cancelled and refunded booking as the reason", async () => {
    fetchMock.mockImplementation(async () => notFound());
    await render(null, true, true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(container.textContent).toContain(
      "Recordings are no longer available because this booking was cancelled and refunded.",
    );
    expect(container.textContent).not.toContain("available to this booking's");
  });
});

describe("a class with a make-up: the schedule and the Recordings card", () => {
  const DAY = 86_400_000;
  const session = (
    id: string,
    ordinal: number,
    days: number,
    completionStatus: string,
  ) => ({
    id,
    ordinal,
    startsAt: new Date(Date.now() + days * DAY),
    completionStatus,
    hostCancelledAt: completionStatus === "CANCELLED" ? new Date() : null,
  });
  // By date the recorded make-up is the third row; its stored number is 2.
  const sessions = [
    session("occ-1", 1, -9, "COMPLETED"),
    session("occ-2", 2, -6, "CANCELLED"),
    session("occ-2-again", 2, -2, "COMPLETED"),
    session("occ-3", 3, 5, "SCHEDULED"),
  ];
  const recorded = (ordinal: number) => ({
    ordinal,
    number: ordinal,
    startsAt: "2026-12-10T10:00:00.000Z",
    state: "recorded",
    parts: [{ recordingId: `rec-${ordinal}`, partNo: 1, partCount: 1 }],
  });

  it("name the make-up by the same stored number", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/recordings")
        ? {
            ok: true,
            status: 200,
            json: async () => ({ slots: [recorded(1), recorded(2)] }),
          }
        : notFound(),
    );
    await render(
      null,
      false,
      false,
      <SessionSchedule
        occurrences={sessions.map((s) => ({
          occurrenceId: s.id,
          appointmentId: "appt-1",
          startsAt: s.startsAt,
          endsAt: new Date(s.startsAt.getTime() + 3_600_000),
          isTentative: false,
          completionStatus: s.completionStatus,
          meetingEndedAt: null,
          meetingEndedReason: null,
          parked: false,
        }))}
        storedNumbers={storedSessionNumbers(sessions)}
        cancelledNote={() => "Cancelled by the host"}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // Past rows are folded behind a disclosure.
    await act(async () =>
      container.querySelector<HTMLButtonElement>("[aria-expanded]")?.click(),
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Latest: Session 2");
    expect(text).toContain("Session 2 · make-up");
    expect(text).toContain("Session 2 · Cancelled by the host");
    expect(text).toContain("Session 3");
    expect(text).not.toContain("Session 4");
  });
});
