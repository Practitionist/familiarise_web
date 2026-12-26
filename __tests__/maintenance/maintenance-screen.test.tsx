/** The maintenance screen opens again by itself and returns to the wanted page. */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));

import MaintenancePage from "@/app/maintenance/page";
import { returnPath } from "@/app/maintenance/return-path";

const fetchMock = vi.fn();
const health = (phase: string) =>
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify({ maintenance: { phase } })),
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("where to go when maintenance ends", () => {
  it("reloads a rewritten page and follows only a path on this site", () => {
    expect(returnPath({ pathname: "/meetings/m1", search: "" })).toBeNull();
    const at = (search: string) =>
      returnPath({ pathname: "/maintenance", search });
    expect(at("?next=%2Fmeetings%2Fm1")).toBe("/meetings/m1");
    for (const next of [
      "https://evil.example",
      "//evil.example",
      "/maintenance",
    ]) {
      expect(at(`?next=${encodeURIComponent(next)}`)).toBe("/");
    }
  });
});

describe("the screen", () => {
  it("stays while the site is offline", async () => {
    health("OFFLINE");
    await act(async () => {
      render(<MaintenancePage />);
    });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(
      screen.getByRole("heading", { name: "We’re fixing a few things." }),
    ).toBeVisible();
  });

  it.each(["OFF", "DEGRADED"])("lets people through on %s", async (phase) => {
    health(phase);
    await act(async () => {
      render(<MaintenancePage />);
    });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(
      screen.getByRole("heading", { name: "We’re back. Taking you in." }),
    ).toBeVisible();
  });
});
