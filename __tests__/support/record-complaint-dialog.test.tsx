/** While a complaint is being recorded, nothing in the dialog can change or close it. */
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({ useBackofficeCapability: () => ({ basePath: "/dashboard/staff" }) }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock(
  "../../components/dashboard/backoffice/support/UserSearchCombobox",
  () => ({ UserSearchCombobox: () => null }),
);

import { z } from "zod";
import { RecordComplaintDialog } from "../../components/dashboard/backoffice/support/RecordComplaintDialog";
import { opsReasonSchema } from "../../lib/backoffice/ops-reason";
import { StaffComplaintShape } from "../../schemas/staff-complaint";
import {
  fromOperatorWallTime,
  toOperatorWallTime,
} from "../../lib/time/operator-zone";

const originalFetch = global.fetch;
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  global.fetch = originalFetch;
});

it("locks the fields, Cancel and dismissal while the request is in flight", async () => {
  // A request that never settles: the first submit may still commit.
  global.fetch = vi.fn(
    () => new Promise<Response>(() => undefined),
  ) as unknown as typeof fetch;
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecordComplaintDialog open onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  );
  const type = (label: RegExp, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  type(/Name, if no account/, "Meera Iyer");
  type(/Email, if no account/, "meera@example.com");
  type(/Subject/, "Refund not received");
  type(/as they put it/, "She wrote that her refund has not arrived.");
  type(/Why you are recording it/, "Complaint emailed to the officer");
  fireEvent.click(screen.getByRole("button", { name: /Record complaint/ }));

  await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
  expect(screen.getByLabelText(/Subject/)).toBeDisabled();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
});

it("sends the time a complaint was received, as the door parses it", async () => {
  global.fetch = vi.fn(
    () => new Promise<Response>(() => undefined),
  ) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecordComplaintDialog open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
  const type = (label: RegExp, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  type(/Name, if no account/, "Meera Iyer");
  type(/Email, if no account/, "meera@example.com");
  type(/Subject/, "Refund not received");
  type(/as they put it/, "She wrote that her refund has not arrived.");
  type(/Why you are recording it/, "Complaint emailed to the officer");
  const wall = toOperatorWallTime(new Date(Date.now() - 2 * 3_600_000));
  type(/When it was received/, wall);
  fireEvent.click(screen.getByRole("button", { name: /Record complaint/ }));

  await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
  const [, init] = vi.mocked(global.fetch, { deep: true }).mock.calls[0];
  const sent = z
    .object(StaffComplaintShape)
    .extend({ reason: opsReasonSchema })
    .parse(JSON.parse(String(init?.body)));
  expect(sent.receivedAt).toBe(fromOperatorWallTime(wall)?.toISOString());
});
