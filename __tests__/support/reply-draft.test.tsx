/**
 * @vitest-environment jsdom
 */

/**
 * A reply draft belongs to one operator, survives a newer edit elsewhere, and a
 * send that was never answered is resent as the same turn.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const viewer = vi.hoisted(() => ({ id: "op-1" }));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({ viewerId: viewer.id }),
  }),
);
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { useReplyDraft } from "@/components/dashboard/backoffice/support/CaseConversation";
import { useCaseMutations } from "@/components/dashboard/backoffice/support/useCaseMutations";
import type { CaseWorkspace } from "@/types/support-case";

const originalFetch = global.fetch;
beforeEach(() => {
  viewer.id = "op-1";
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

const draftOf = () => renderHook(() => useReplyDraft("c_case-1"));

it("never shows one operator's draft to another on the same browser", () => {
  const first = draftOf();
  act(() => first.result.current[1]("Half a reply"));
  first.unmount();
  viewer.id = "op-2";
  expect(draftOf().result.current[0]).toBe("");
  viewer.id = "op-1";
  expect(draftOf().result.current[0]).toBe("Half a reply");
});

it("keeps a newer draft saved elsewhere when an older one is sent", () => {
  const first = draftOf();
  const second = draftOf();
  act(() => first.result.current[1]("Sent text"));
  act(() => second.result.current[1]("Newer text"));
  act(() => first.result.current[2]("Sent text"));
  expect(draftOf().result.current[0]).toBe("Newer text");
  act(() => second.result.current[2]("Newer text"));
  expect(draftOf().result.current[0]).toBe("");
});

/** One send from a freshly loaded page; returns the turn id it carried. */
async function sendOnce(message: string, answered: boolean) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
    if (!answered) throw new TypeError("Failed to fetch");
    return { ok: true, status: 200, json: async () => ({}) };
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  const client = new QueryClient();
  const hook = renderHook(
    () => useCaseMutations({ caseId: "case-1" } as unknown as CaseWorkspace),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  await act(async () => {
    await hook.result.current.reply
      .mutateAsync({ message, note: false })
      .catch(() => undefined);
  });
  hook.unmount();
  const sent = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
  return (JSON.parse(String(sent?.[1]?.body)) as { clientTurnId: string })
    .clientTurnId;
}

it("resends an unanswered reply as the same turn after a reload", async () => {
  const lost = await sendOnce("Your refund is on its way.", false);
  expect(await sendOnce("Your refund is on its way.", true)).toBe(lost);
  // Answered now, so saying it again is a new turn.
  expect(await sendOnce("Your refund is on its way.", true)).not.toBe(lost);
});

it("uses a new turn when the text was edited", async () => {
  const lost = await sendOnce("First wording", false);
  expect(await sendOnce("Second wording", true)).not.toBe(lost);
});
