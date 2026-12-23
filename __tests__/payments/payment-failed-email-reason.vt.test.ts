/** @vitest-environment node */

// The payment emails name the booking's own type and expert, and the failed one
// gives the gateway's reason in words, never the plan's own description.

import { describe, expect, it, vi } from "vitest";
const mockRender = vi.hoisted(() =>
  vi.fn(async function (_args: Record<string, unknown>) {
    return {
      subject: "s",
      html: "h",
      text: "t",
    };
  }),
);

vi.mock("@/lib/email", () => ({
  renderPaymentFailedEmail: (args: Record<string, unknown>) => mockRender(args),
  renderPaymentSuccessEmail: (args: Record<string, unknown>) =>
    mockRender(args),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/novu", () => ({}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

import {
  preparePaymentFailedEmail,
  preparePaymentSuccessEmail,
} from "@/lib/payments/webhooks/staged-emails";

const db = {
  appointment: {
    findUnique: vi.fn(async function () {
      return {
        appointmentType: "CONSULTATION",
        consultation: {
          consultationPlan: {
            expertProfile: { user: { name: "Asha Rao" } },
          },
        },
        mentorship: null,
      };
    }),
  },
} as unknown as Parameters<typeof preparePaymentFailedEmail>[1];

const payment = {
  id: "pay_1",
  appointmentId: "appt_1",
  amountPaise: 150_000,
  currency: "INR",
  user: { email: "learner@example.com", name: "Learner" },
  description: "Career mentorship – 4 sessions",
};

async function reasonFor(failureReason?: string | null): Promise<string> {
  mockRender.mockClear();
  await preparePaymentFailedEmail({ ...payment, failureReason }, db);
  expect(mockRender).toHaveBeenCalledTimes(1);
  return String(mockRender.mock.calls[0][0].failureReason ?? "");
}

describe("payment-failed email reason", () => {
  it("names a gateway code in words", async () => {
    await expect(reasonFor("card_declined")).resolves.toBe(
      "Your card was declined",
    );
  });

  it("passes the gateway's own sentence through", async () => {
    await expect(
      reasonFor("Payment was declined by the issuing bank."),
    ).resolves.toBe("Payment was declined by the issuing bank.");
  });

  it("falls back to a plain sentence and never prints the plan description", async () => {
    const reason = await reasonFor(undefined);
    expect(reason).toBe("The payment could not be processed");
    expect(reason).not.toContain("mentorship");
  });
});

/** A booking as the emails' reads return it: one relation set, the others null. */
const bookingWith = (relation: object) => ({
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
  ...relation,
});
const expert = {
  expertProfile: { user: { id: "u-expert", name: "Asha Rao" } },
};

describe.each([
  ["TRIAL", "trial", { trial: { mentorshipPlan: expert } }, "payments"],
  ["WEBINAR", "webinar", { webinar: { webinarPlan: expert } }, "payments"],
  ["CLASS", "class", { class: { classPlan: expert } }, "payments"],
  [
    "MENTORSHIP",
    "mentorship",
    { mentorship: { mentorshipPlan: expert } },
    "checkout/pay/pay_1",
  ],
])("a %s booking's payment emails", (stored, word, relation, retryPath) => {
  it("say so and name the expert when the payment fails", async () => {
    mockRender.mockClear();
    await preparePaymentFailedEmail(payment, {
      appointment: {
        findUnique: vi.fn(async function () {
          return {
            appointmentType: stored,
            ...bookingWith(relation),
          };
        }),
      },
    } as unknown as Parameters<typeof preparePaymentFailedEmail>[1]);
    expect(mockRender.mock.calls[0][0]).toMatchObject({
      appointmentType: word,
      consultantName: "Asha Rao",
      retryUrl: expect.stringContaining(retryPath),
    });
  });

  it("say so when the payment succeeds", async () => {
    mockRender.mockClear();
    await preparePaymentSuccessEmail(
      payment as unknown as Parameters<typeof preparePaymentSuccessEmail>[0],
      bookingWith(relation) as unknown as Parameters<
        typeof preparePaymentSuccessEmail
      >[1],
      stored,
    );
    expect(mockRender.mock.calls[0][0]).toMatchObject({
      appointmentType: word,
      consultantName: "Asha Rao",
    });
  });
});
