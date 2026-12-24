/**
 * @vitest-environment jsdom
 */
import { expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { ReportConcernButton } from "@/components/events/ReportConcernButton";
it("opens the tab inside the click, before the link arrives", async () => {
  const tab = {
    location: { href: "" },
    opener: {} as unknown,
    close: vi.fn(),
  };
  const open = vi
    .spyOn(window, "open")
    .mockReturnValue(tab as unknown as Window);
  type Answer = { ok: boolean; json: () => Promise<unknown> };
  let answer: (value: Answer) => void = () => undefined;
  globalThis.fetch = vi.fn(
    () => new Promise<Answer>((resolve) => (answer = resolve)),
  ) as unknown as typeof fetch;
  render(<ReportConcernButton endpoint="/api/meetings/call-1/support" />);
  fireEvent.click(screen.getByRole("button", { name: /Report a concern/ }));
  expect(open).toHaveBeenCalledTimes(1);
  answer({ ok: true, json: async () => ({ href: "/dashboard/x" }) });
  await waitFor(() => expect(tab.location.href).toBe("/dashboard/x"));
  expect(tab.opener).toBeNull();
});
