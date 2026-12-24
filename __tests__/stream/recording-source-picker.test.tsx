/**
 * The plan owner's "Share recordings from" control: a load that fails shows
 * its error with Retry instead of hiding the control; a non-owner's empty
 * answer and a plan with nothing to share still show nothing.
 */
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { RecordingSourcePicker } from "@/components/recordings/RecordingSourcePicker";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

const json = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    json: async () => body,
  }) as Response;

const renderPicker = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RecordingSourcePicker
        appointmentId="apt-1"
        kind="class"
        instanceId="cls-1"
      />
    </QueryClientProvider>,
  );

const view = {
  sourceId: null,
  options: [
    {
      id: "cls-0",
      label: "Batch that started 3 Oct 2026",
      recordedSessions: 2,
    },
  ],
};

describe("RecordingSourcePicker", () => {
  it("shows a failed load with Retry, and Retry shows the control once the load succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ code: "SERVER_ERROR" }, 500))
      .mockResolvedValue(json(view));
    global.fetch = fetchMock as unknown as typeof fetch;
    renderPicker();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/share recordings from/i);
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() =>
      expect(
        screen.getByLabelText(/share recordings from/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows nothing to a non-owner, or when no other run has anything to share", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ code: "FORBIDDEN" }, 403))
      .mockResolvedValue(
        json({ sourceId: null, options: [] }),
      ) as unknown as typeof fetch;
    const first = renderPicker();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    expect(first.container).toBeEmptyDOMElement();
    first.unmount();

    const second = renderPicker();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
    expect(second.container).toBeEmptyDOMElement();
  });
});
