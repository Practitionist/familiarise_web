import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPost = jest.fn();
jest.mock("../../lib/auth/identity-header", () => ({
  fetchWithIdentity: (...a: unknown[]) => mockPost(...a),
}));
jest.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}));
jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock(
  "../../app/dashboard/organization/[orgId]/appointments/AllocateOrgBookingDialog",
  () => ({ AllocateOrgBookingDialog: () => null }),
);

import { OrgActorDetail } from "../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/OrgActorDetail";

const QUOTE = {
  refundPct: 100,
  estimatedRefundPaise: 150_000,
  currency: "INR",
  hoursUntilNextSession: 48,
  prorated: false,
  fundingRail: "INTERNAL",
  creditRestoresInFull: false,
  expectedPaid: true,
};
const answer = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

/** Opens the organisation's cancel dialog on a booking of `kind`; the preview answers `previews` in turn. */
function openCancel(
  kind: "CONSULTATION" | "WEBINAR",
  ...previews: ReturnType<typeof answer>[]
) {
  const preview = jest.fn();
  previews.forEach((p) => preview.mockResolvedValueOnce(p));
  globalThis.fetch = preview as unknown as typeof fetch;
  mockPost.mockReset().mockResolvedValue(answer(200, {}));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OrgActorDetail
        orgId="org-1"
        orgName="Acme"
        appointmentId="apt-1"
        meta={{
          title: "Career chat",
          kind,
          status: "APPROVED",
          expertName: "Expert",
          learnerName: "Learner",
          learnerUserId: "u-learner",
          expertProfileId: "cp-1",
          sessionMinutes: 60,
          sessions: [],
        }}
        canCancel
        canReschedule={false}
        isSubscription={false}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel booking" }));
}

const confirm = () => {
  const buttons = screen.getAllByRole("button", {
    name: "Cancel booking",
    hidden: true,
  });
  fireEvent.click(buttons[buttons.length - 1]);
};
const sentBody = () => JSON.parse(mockPost.mock.calls[0][1].body);

it("sends no cancel while the refund has not loaded, then sends the figure Try again shows", async () => {
  openCancel("CONSULTATION", answer(503, {}), answer(200, QUOTE));
  const again = await screen.findByRole("button", { name: "Try again" });
  confirm();
  expect(
    await screen.findByText(/The refund hasn't loaded yet/),
  ).toBeInTheDocument();
  expect(mockPost).not.toHaveBeenCalled();

  fireEvent.click(again);
  await screen.findByText(/₹1,500/);
  confirm();
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  expect(sentBody()).toMatchObject({ expectedRefundPaise: 150_000 });
});

it("still cancels a webinar whose preview failed: a whole event binds no figure", async () => {
  openCancel("WEBINAR", answer(503, {}));
  await screen.findByText(/couldn.t estimate the refund/);
  confirm();
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  expect(sentBody()).not.toHaveProperty("expectedRefundPaise");
});
