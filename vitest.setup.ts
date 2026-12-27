import "@testing-library/jest-dom/vitest";

import { vi } from "vitest";

import { localDatabaseName } from "./__tests__/db/guard";

// Testing Library's `waitFor` advances fake timers only when it finds a `jest` global.
Object.assign(globalThis, {
  jest: { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) },
});

// No test may reach a vendor with a real credential. Every vendor variable the
// machine exports is dropped before each suite; a suite that needs one sets a fake.
const VENDOR_VARIABLE =
  /^(NEXT_PUBLIC_)?(RAZORPAYX?|STREAM|NOVU|UPSTASH|SENTRY|RESEND|STRIPE)_/;
for (const name of Object.keys(process.env)) {
  if (VENDOR_VARIABLE.test(name)) delete process.env[name];
}
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
delete process.env.SUPABASE_ACCESS_TOKEN;

// A missing, empty or off-machine database URL becomes one nothing listens on, naming every
// target field so pg inherits none from PG* variables; an unmocked query then fails locally.
for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
  const value = process.env[name];
  if (!value || localDatabaseName(value) === null) {
    process.env[name] = "postgresql://test:test@127.0.0.1:1/test";
  }
}
// Signed links derive their key from the auth secret; suites that need it unset delete it.
process.env.BETTER_AUTH_SECRET ??= "test-auth-secret-0123456789abcdef";

// Suites send to example addresses; the pre-launch guard's own pin unsets this.
process.env.EMAIL_DELIVERY_MODE ??= "live";
