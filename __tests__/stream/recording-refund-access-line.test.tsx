/**
 * A learner's recordings page says that a full refund of the booking ends
 * their access to its recordings; the host's page does not.
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { recordingKeys } from "@/lib/documents/query-keys";
import type { RecordingBookingView } from "@/lib/stream/recording-slots";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/learner/c_1/appointments/apt_1/recordings",
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import { RecordingSessions } from "@/components/recordings/RecordingSessions";

const LINE =
  "If this booking is refunded in full, you can no longer watch its recordings.";

function renderAs(viewerRole: RecordingBookingView["viewerRole"]) {
  const view: RecordingBookingView = {
    appointmentId: "apt_1",
    kind: "CONSULTATION",
    title: "Career review",
    batchLabel: null,
    viewerRole,
    audience: "one_to_one",
    sharedAcrossRuns: null,
    instanceId: null,
    pageAppointmentId: "apt_1",
    expertName: "Ananya",
    learnerName: "Ravi",
    organizationName: null,
    slots: [],
  };
  const client = new QueryClient();
  client.setQueryData(recordingKeys.appointment("apt_1"), view);
  return render(
    <QueryClientProvider client={client}>
      <RecordingSessions appointmentId="apt_1" backHref="/back" />
    </QueryClientProvider>,
  );
}

it("tells the learner a full refund ends their access, and not the host", () => {
  const { unmount } = renderAs("learner");
  expect(screen.getByText(LINE)).toBeTruthy();
  unmount();
  renderAs("host");
  expect(screen.queryByText(LINE)).toBeNull();
});
