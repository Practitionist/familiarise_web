/**
 * @vitest-environment jsdom
 *
 * The checkout payer picker offers an organisation only when checkout would
 * accept it for this plan; a refused one is disabled with checkout's sentence.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import { OrgPayerSelector } from "@/app/checkout/components/OrgPayerSelector";
import { CheckoutPreviewQuerySchema } from "@/schemas/organizations";

const REFUSAL =
  "No active program assignment covers this booking. Ask your organisation admin to assign you to a Program that covers webinar bookings.";

// The membership fields lib/auth.ts customSession puts on the session.
const membership = vi.hoisted(
  () => (organizationId: string, organizationName: string) => ({
    organizationId,
    organizationName,
    organizationSlug: organizationId,
    organizationLogo: null,
    role: "LEARNER" as const,
    departmentLabel: null,
    canSponsor: true,
    canHost: false,
    fundingSource: "WALLET" as const,
    walletBalancePaise: 250_000,
  }),
);

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "u_1",
        organizationMemberships: [
          membership("org_refused", "Acme"),
          membership("org_ok", "Globex"),
        ],
      },
    },
  }),
}));

const previewBody = (
  fundingRefusal: unknown,
  sessionsFit: {
    fit: number;
    total: number;
    from: string | null;
  } | null = null,
) => ({
  applicable: false,
  programName: null,
  overageBehavior: null,
  coveredPaise: 0,
  marginalPaise: 0,
  surchargePaise: 0,
  willExceedCap: false,
  willBlock: false,
  chargeTo: null,
  sessionsFit,
  reason: "no org-covered allocation",
  fundingRefusal,
});

const fetchMock = vi.fn(async (url: string) => {
  const body = url.includes("/org_refused/")
    ? previewBody({ code: "PROGRAM_ASSIGNMENT_INACTIVE", message: REFUSAL })
    : previewBody(null);
  return { ok: true, json: async () => body };
});

function renderSelector(selectedOrganizationId: string | null) {
  const onSelect = vi.fn();
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <OrgPayerSelector
        selectedOrganizationId={selectedOrganizationId}
        onSelect={onSelect}
        planType="WEBINAR"
        planId="wp_1"
        eventId="w_1"
        discountCode="SAVE10"
        schedulingPeriodStartsAt="2027-01-05T00:00:00.000Z"
        renewsMentorshipId="0199a0b0-0000-7000-8000-000000000001"
      />
    </QueryClientProvider>,
  );
  return { onSelect, client };
}

beforeEach(() => {
  fetchMock.mockClear();
  global.fetch = fetchMock as unknown as typeof fetch;
});

it("disables an organisation checkout would refuse, with the refusal, and keeps one it accepts", async () => {
  const { onSelect } = renderSelector(null);

  await screen.findByText(REFUSAL);
  const refused = screen.getByRole("button", { name: /Bill to Acme/ });
  const accepted = screen.getByRole("button", { name: /Bill to Globex/ });
  expect(refused).toHaveAttribute("aria-disabled", "true");
  expect(accepted).not.toHaveAttribute("aria-disabled");

  fireEvent.click(refused);
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.click(accepted);
  expect(onSelect).toHaveBeenCalledWith("org_ok");

  // What the picker sends is what the preview route parses, the order's event, code, start and renewed plan included.
  for (const [url] of fetchMock.mock.calls) {
    const query = Object.fromEntries(new URL(url, "http://x").searchParams);
    expect(CheckoutPreviewQuerySchema.parse(query)).toEqual({
      planType: "WEBINAR",
      planId: "wp_1",
      eventId: "w_1",
      discountCode: "SAVE10",
      schedulingPeriodStartsAt: "2027-01-05T00:00:00.000Z",
      renewsMentorshipId: "0199a0b0-0000-7000-8000-000000000001",
    });
  }
});

it("a refused row takes keyboard focus and announces why, at full contrast", async () => {
  const { onSelect } = renderSelector(null);

  await screen.findByText(REFUSAL);
  const refused = screen.getByRole("button", { name: "Bill to Acme" });
  refused.focus();
  expect(refused).toHaveFocus();
  expect(refused).toHaveAccessibleDescription(REFUSAL);
  expect(refused.className).not.toMatch(/opacity/);
  // Enter and Space on a focused button dispatch this click.
  fireEvent.click(refused);
  expect(onSelect).not.toHaveBeenCalled();
});

it("clears a selected organisation once checkout's refusal for it arrives", async () => {
  const { onSelect } = renderSelector("org_refused");

  await waitFor(() => expect(onSelect).toHaveBeenCalledWith(null));
});

it("a refresh that fails drops the cached refusal, so Pay decides as it does for any failed preview", async () => {
  const { onSelect, client } = renderSelector(null);
  await screen.findByText(REFUSAL);

  // The picker throws on !ok before it reads the body.
  fetchMock.mockImplementationOnce(async function () {
    return {
      ok: false,
      json: async () => previewBody(null),
    };
  });
  await act(() =>
    client.refetchQueries({
      queryKey: ["overage-preview", "org_refused"],
    }),
  );

  const acme = screen.getByRole("button", { name: /Bill to Acme/ });
  await waitFor(() => expect(acme).not.toHaveAttribute("aria-disabled"));
  expect(screen.queryByText(REFUSAL)).toBeNull();
  fireEvent.click(acme);
  expect(onSelect).toHaveBeenCalledWith("org_refused");
});

// The preview's answer for a mentorship of 8 sessions on a programme that blocks; the last starts in January.
it.each([
  [
    4,
    null,
    "4 of 8 sessions fit your organisation's limit now. The rest wait until the limit is renewed or raised.",
  ],
  [
    1,
    null,
    "1 of 8 sessions fits your organisation's limit now. The rest wait until the limit is renewed or raised.",
  ],
  [
    7,
    null,
    "7 of 8 sessions fit your organisation's limit now. The other one waits until the limit is renewed or raised.",
  ],
  [8, null, null],
  [
    4,
    "2026-12-31T18:30:00.000Z",
    "4 of 8 sessions fit your organisation's limit for the period that starts on 1 January 2027. The rest wait until the limit is renewed or raised.",
  ],
  [8, "2026-12-31T18:30:00.000Z", null],
])(
  "warns before the member books when only %i of 8 sessions fit (later period: %s)",
  async (fit, from, warning) => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        ...previewBody(null, { fit, total: 8, from }),
        applicable: true,
        willExceedCap: fit < 8,
      }),
    }));
    const { client } = renderSelector("org_ok");
    await waitFor(() => expect(client.isFetching()).toBe(0));

    expect(screen.queryByText(/sessions fits? your/)?.textContent ?? null).toBe(
      warning,
    );
  },
);
