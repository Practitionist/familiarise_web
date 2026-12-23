/**
 * @vitest-environment jsdom
 */

/**
 * After a self-service answer the drawer ends in "Resolved" and hides its
 * footer, so a person who still needs help must be able to ask for one from the
 * answer itself, without a rating step.
 */

import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/lib/time/use-zone-clock", () => ({
  useZoneClock: () => ({ zone: "UTC", now: () => new Date(0) }),
}));

import { PlatformSupportSheet } from "@/components/support/PlatformSupportSheet";

const resolvedTurn = {
  messages: [{ sender: "BOT", body: "Here is the answer." }],
  nextNodeId: null,
  actions: [],
  resolved: true,
  escalated: false,
};

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const body =
      init?.method === "POST"
        ? resolvedTurn
        : { flows: [{ id: "payments", title: "Payments", description: "d" }] };
    return { ok: true, json: async () => ({ data: body }) };
  }) as unknown as typeof fetch;
});

it("offers 'Talk to a person' after a resolved answer, and opens the handoff form", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlatformSupportSheet open onOpenChange={() => undefined} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /Payments/ }));
  await screen.findByText("Resolved");

  // No rating question is asked.
  expect(screen.queryByText(/helpful/i)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Talk to a person" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Send to the support team" }),
    ).toBeInTheDocument(),
  );
});
