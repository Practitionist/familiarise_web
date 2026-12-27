/**
 * Saving the recording source confirms with a toast; a failed save still
 * shows its error toast and no confirmation.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { RecordingSourcePicker } from "@/components/recordings/RecordingSourcePicker";

function renderWith(patchStatus: number) {
  global.fetch = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "PATCH"
      ? {
          ok: patchStatus < 400,
          status: patchStatus,
          json: async () => ({ code: "SERVER_ERROR" }),
        }
      : {
          ok: true,
          status: 200,
          json: async () => ({
            sourceId: "batch_2",
            options: [
              {
                id: "batch_2",
                label: "Batch that started 3 Oct 2026, 10:00 am",
                recordedSessions: 4,
              },
            ],
          }),
        },
  ) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecordingSourcePicker
        appointmentId="apt_1"
        kind="class"
        instanceId="class_1"
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => mockToast.mockReset());

it("confirms a saved choice with a toast", async () => {
  renderWith(200);
  fireEvent.click(await screen.findByRole("button", { name: "Clear" }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({ title: "Sharing turned off" }),
  );
});

it("shows only the error when the save fails", async () => {
  renderWith(500);
  fireEvent.click(await screen.findByRole("button", { name: "Clear" }));
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ variant: "destructive" }),
  );
});
