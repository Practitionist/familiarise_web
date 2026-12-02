import "@testing-library/jest-dom";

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

// A database URL that is not this machine's own Postgres is replaced with one
// nothing listens on, so an unmocked query fails instead of reaching a shared database.
const onThisMachine = (url: string): boolean => {
  try {
    return ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};
for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
  const value = process.env[name];
  if (value && !onThisMachine(value)) {
    process.env[name] = "postgresql://jest:jest@127.0.0.1:1/jest";
  }
}
// Signed links derive their key from the auth secret; suites that need it unset delete it.
process.env.BETTER_AUTH_SECRET ??= "jest-auth-secret-0123456789abcdef";

// Suites send to example addresses; the pre-launch guard's own pin unsets this.
process.env.EMAIL_DELIVERY_MODE ??= "live";
