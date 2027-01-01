import { afterAll, beforeAll } from "vitest";
/** A valid GSTIN in Haryana (06), the registered office's state in lib/company.ts. */
export const REGISTERED_TEST_GSTIN = "06AAFCF1234Q1ZN";

/** The earliest moment the platform accepts: a sale dated from then on is real. */
export const REAL_MONEY_FROM = "2026-12-31T00:00:00+05:30";

function restore(name: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

/** Runs the enclosing suite as a GST-registered platform that takes real money, and restores both settings after it. */
export function runAsRegisteredPlatform(): void {
  let gstin: string | undefined;
  let liveFrom: string | undefined;
  beforeAll(() => {
    gstin = process.env.PLATFORM_GSTIN;
    liveFrom = process.env.PAYMENTS_LIVE_FROM;
    process.env.PLATFORM_GSTIN = REGISTERED_TEST_GSTIN;
    process.env.PAYMENTS_LIVE_FROM = REAL_MONEY_FROM;
  });
  afterAll(() => {
    restore("PLATFORM_GSTIN", gstin);
    restore("PAYMENTS_LIVE_FROM", liveFrom);
  });
}

/** Runs the enclosing suite as an unregistered platform (PLATFORM_GSTIN unset) and restores it after. */
export function runAsUnregisteredPlatform(): void {
  let previous: string | undefined;
  beforeAll(() => {
    previous = process.env.PLATFORM_GSTIN;
    delete process.env.PLATFORM_GSTIN;
  });
  afterAll(() => restore("PLATFORM_GSTIN", previous));
}

/** Runs the enclosing suite with real money on from {@link REAL_MONEY_FROM}, and restores the setting after it. */
export function runOnRealMoney(): void {
  let previous: string | undefined;
  beforeAll(() => {
    previous = process.env.PAYMENTS_LIVE_FROM;
    process.env.PAYMENTS_LIVE_FROM = REAL_MONEY_FROM;
  });
  afterAll(() => restore("PAYMENTS_LIVE_FROM", previous));
}
