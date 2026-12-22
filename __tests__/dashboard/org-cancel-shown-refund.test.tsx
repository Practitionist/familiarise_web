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

import { TrialCancelBodySchema } from "../../schemas/trials";
import { HostedSessionsList } from "../../app/dashboard/organization/[orgId]/members/HostedSessionsList";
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

let mockPreview: jest.Mock;
/** Opens the organisation's cancel dialog on a booking of `kind`; the preview answers `previews` in turn. */
function openCancel(
  kind: "CONSULTATION" | "WEBINAR" | "TRIAL",
  ...previews: ReturnType<typeof answer>[]
) {
  const preview = jest.fn();
  previews.forEach((p) => preview.mockResolvedValueOnce(p));
  globalThis.fetch = preview as unknown as typeof fetch;
  mockPreview = preview;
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
        trialId={kind === "TRIAL" ? "trial-1" : null}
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

it("a trial is quoted and cancelled at the trial's own door, with a body that door parses", async () => {
  openCancel("TRIAL", answer(200, QUOTE));
  await screen.findByText(/₹1,500/);
  expect(mockPreview.mock.calls[0][0]).toBe(
    "/api/trials/trial-1/cancel/preview",
  );
  confirm();
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  const [url, init] = mockPost.mock.calls[0];
  expect([url, init.method]).toEqual(["/api/trials/trial-1", "DELETE"]);
  expect(TrialCancelBodySchema.strict().parse(sentBody())).toEqual({
    confirmedRefundPaise: 150_000,
    expectedPaid: true,
  });
});

it("an unpaid trial's click says so, and a payment that landed meanwhile is quoted afresh", async () => {
  openCancel("TRIAL", answer(200, { paid: false }), answer(200, QUOTE));
  await screen.findByText(/Nothing was paid/);
  mockPost.mockResolvedValue(
    answer(409, {
      code: "REFUND_QUOTE_CHANGED",
      error: "Your payment just went through.",
      quote: {
        estimatedRefundPaise: 150_000,
        refundPct: 100,
        creditRestoresInFull: false,
      },
    }),
  );
  confirm();
  await screen.findByText(/₹1,500.00/, { selector: "span" });
  expect(TrialCancelBodySchema.strict().parse(sentBody())).toEqual({
    confirmedRefundPaise: 0,
    expectedPaid: false,
  });
});

it("the list of sessions an expert still hosts links a trial like any other booking", () => {
  render(
    <HostedSessionsList
      orgId="org-1"
      sessions={[
        {
          appointmentId: "apt-t",
          kind: "TRIAL",
          title: "Career plan",
          startsAt: null,
        },
      ]}
    />,
  );
  expect(screen.getByRole("link", { name: "Career plan" })).toHaveAttribute(
    "href",
    "/dashboard/organization/org-1/appointments/apt-t",
  );
  expect(screen.queryByText(/support team/)).not.toBeInTheDocument();
});
