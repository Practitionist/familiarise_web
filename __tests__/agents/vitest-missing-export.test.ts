/** @vitest-environment node */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/feature-flags", () => ({}));

describe("the missing-export check", () => {
  it("records a read of an export the factory left out, even when the throw is caught", async () => {
    const flags = await import("@/lib/feature-flags");
    let swallowed = false;
    try {
      void flags.ENABLE_HOST_ORGS;
    } catch {
      swallowed = true;
    }
    expect(swallowed).toBe(true);
    expect([...globalThis.missingMockExports]).toEqual([
      'No "ENABLE_HOST_ORGS" export is defined on the "@/lib/feature-flags" mock',
    ]);
    // Drained, so that this suite itself passes the check.
    globalThis.missingMockExports.clear();
  });
});
