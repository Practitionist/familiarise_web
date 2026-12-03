/** @jest-environment node */
import { getResendClient } from "@/lib/email/deliver";

const VENDOR_VARIABLE =
  /^(NEXT_PUBLIC_)?(RAZORPAYX?|STREAM|NOVU|UPSTASH|SENTRY|RESEND|STRIPE)_/;

describe("the jest setup", () => {
  it("leaves no vendor variable for a suite to read", () => {
    const held = Object.keys(process.env).filter((name) =>
      VENDOR_VARIABLE.test(name),
    );
    expect(held).toEqual([]);
  });

  it("leaves no Resend key, so a suite can never send real mail", () => {
    expect(process.env.RESEND_API_KEY).toBeUndefined();
    expect(getResendClient()).toBeNull();
  });

  it("pins the storage credentials to test values", () => {
    expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBe(
      "https://test.supabase.co",
    );
    expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBe("test-service-role-key");
    expect(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY).toBeUndefined();
    expect(process.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
  });

  it("never keeps a database URL that points off this machine", () => {
    for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
      const value = process.env[name];
      if (value === undefined) continue;
      expect(new URL(value).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    }
  });
});
