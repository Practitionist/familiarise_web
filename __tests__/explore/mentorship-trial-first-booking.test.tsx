/**
 * An expert with no learner profile yet books a first trial from the real
 * trial step: the profile read answers 404, and the step still posts a body
 * that POST /api/trials parses, leaving the profile to the route.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { CreateTrialSchema } from "@/schemas/trials";

const mockToast = vi.hoisted(() => vi.fn());

vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-expert" } } }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/explore/experts/cp-other",
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({ formatBuyerPriceLabel: () => "₹0" }),
}));
vi.mock("@/lib/scheduling/use-availability-window", () => ({
  invalidateAvailability: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
// The picker hands back one window of the trial's length.
vi.mock("@/components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: ({
    onChange,
  }: {
    onChange: (v: { startsAt: string; endsAt: string }) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        onChange({
          startsAt: "2027-01-05T10:00:00.000Z",
          endsAt: "2027-01-05T10:30:00.000Z",
        })
      }
    >
      Pick a time
    </button>
  ),
}));

import { MentorshipTrialStep } from "@/app/explore/experts/[expertId]/components/MentorshipTrialStep";

type Call = { url: string; method: string; body: unknown };
const calls: Call[] = [];

// jsdom has no Response: the fields requireJsonResponse reads.
const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get: (name: string) =>
      name.toLowerCase() === "content-type" ? "application/json" : null,
  },
  json: async () => body,
});

beforeEach(() => {
  calls.length = 0;
  mockToast.mockClear();
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.startsWith("/api/profiles/learner")) {
      return json(404, { error: "Learner profile not found" });
    }
    if (url === "/api/trials" && method === "POST") {
      return json(201, { success: true });
    }
    return json(500, { error: "unexpected call" });
  });
  Object.assign(global, { fetch: fetchMock });
});

it("posts the first trial without a learner profile, and the route's schema accepts it", async () => {
  render(
    <MentorshipTrialStep
      expertProfileId="cp-other"
      expertName="Other Expert"
      mentorshipPlanId="plan-1"
      planTitle="Mentorship"
      trialDurationMinutes={30}
      trialPricePaise={0}
      zone="Asia/Kolkata"
      onBack={vi.fn()}
      onDone={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText("Pick a time"));
  fireEvent.click(screen.getByText("Book trial"));

  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Trial booked" }),
    ),
  );
  const posted = calls.find((c) => c.url === "/api/trials");
  expect(posted?.method).toBe("POST");
  const parsed = CreateTrialSchema.safeParse(posted?.body);
  expect(parsed.success).toBe(true);
  expect(parsed.data?.learnerProfileId).toBeUndefined();
  // No profile, so no earlier trial to check: the route's own guards decide.
  expect(calls.some((c) => c.url.includes("check-eligibility"))).toBe(false);
});
