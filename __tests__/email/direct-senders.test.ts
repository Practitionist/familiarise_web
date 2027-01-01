/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deliver = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock("@/lib/email/deliver", async () => ({
  ...(await vi.importActual<typeof import("@/lib/email/deliver")>(
    "@/lib/email/deliver",
  )),
  deliver,
}));

import {
  sendContactInquiryEmail,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "@/lib/email";

beforeEach(() => deliver.mockClear());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sendContactInquiryEmail", () => {
  const inquiry = {
    firstName: "Asha",
    lastName: "Rao",
    email: "asha@example.in",
    subject: "Pricing",
    message: "Hello",
  };

  it.each([
    [
      "general",
      "MSG-0A1B2C3D",
      "[Contact MSG-0A1B2C3D] Pricing",
      "contact:asha@example.in",
    ],
    [
      "grievance",
      "FAM-2026-000042",
      "[Grievance FAM-2026-000042] Pricing",
      "grievance:FAM-2026-000042",
    ],
  ])(
    "puts a %s message's reference in the subject and the body",
    async (category, referenceNumber, subject, entityRef) => {
      await sendContactInquiryEmail({ ...inquiry, category, referenceNumber });

      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({
          subject,
          text: expect.stringContaining(referenceNumber),
        }),
        "CONTACT_INQUIRY",
        expect.objectContaining({ entityRef }),
      );
    },
  );
});

it("links a reset that comes back to where the person was going", async () => {
  await sendPasswordResetEmail({
    email: "asha@example.in",
    name: "Asha",
    token: "t+1",
    callbackUrl: "/checkout/p-1",
  });

  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({
      text: expect.stringContaining(
        "/auth/reset-password?token=t%2B1&callbackUrl=%2Fcheckout%2Fp-1",
      ),
    }),
    "PASSWORD_RESET",
    expect.anything(),
  );
});

it.each(["production", "test"])(
  "never logs a sign-up code when NODE_ENV is %s",
  async (env) => {
    vi.stubEnv("NODE_ENV", env);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sendVerificationEmail({
      email: "asha@example.in",
      otp: "482913",
      expiresInMinutes: 10,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("482913");
  },
);
