/**
 * @vitest-environment node
 */

// A bank transfer's received-on day is refused only when it is after today in India.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receivedOnSchema } from "../../schemas/backoffice/invoice-receipt";

describe("receivedOnSchema", () => {
  beforeEach(() => {
    // 02:00 IST on 8 December is still 7 December in UTC.
    vi.useFakeTimers({ now: new Date("2026-12-07T20:30:00.000Z") });
  });
  afterEach(() => vi.useRealTimers());

  it("accepts today's IST date before 05:30 IST", () => {
    const parsed = receivedOnSchema.safeParse("2026-12-08");
    expect(parsed.success).toBe(true);
    expect(parsed.data?.toISOString()).toBe("2026-12-08T00:00:00.000Z");
  });

  it("refuses tomorrow's IST date", () => {
    expect(receivedOnSchema.safeParse("2026-12-09").success).toBe(false);
  });
});
