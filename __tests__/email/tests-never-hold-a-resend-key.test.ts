/** @jest-environment node */
import { getResendClient } from "@/lib/email/deliver";

describe("the jest setup", () => {
  it("leaves no Resend key, so a suite can never send real mail", () => {
    expect(process.env.RESEND_API_KEY).toBeUndefined();
    expect(getResendClient()).toBeNull();
  });
});
